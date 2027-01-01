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
  delete process.env.NGROK_AUTH_TOKEN;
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

export async function activateTestLicense(plan: "pro" | "max" = "pro"): Promise<void> {
  const { saveLicense, defaultLicenseState, invalidateCache } = await import("../src/license.js");
  saveLicense({ ...defaultLicenseState(), status: "active", plan });
  invalidateCache();
}

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    signal: AbortSignal;
    suggestions?: unknown[];
    suppressAlwaysAllowRule?: boolean;
    matchedAskRule?: unknown;
    autoModeUnchecked?: true;
  }
) => Promise<{ behavior: "allow" | "deny"; updatedPermissions?: unknown[] }>;

interface UserMessage {
  uuid?: string;
  message: { content: string };
}

/** One Claude process, as the SDK's query() would start it. */
export interface FakeSession {
  options: Record<string, unknown> & { canUseTool: CanUseTool };
  id: string;
  model: string | undefined;
  /** The permission mode Claude is in. */
  mode: string | undefined;
  effort: string | null | undefined;
  interrupts: number;
  closed: boolean;
  /** Send any message from Claude. */
  emit: (message: Record<string, unknown>) => void;
  /** A turn nobody asked for: a cron job fired or a background task finished. */
  backgroundTurn: (text: string) => void;
  /** End the process as if it had crashed. */
  crash: (message: string) => void;
}

/** One message from the user, and how Claude answers it. */
export interface FakeCall {
  prompt: string;
  uuid: string;
  options: FakeSession["options"];
  session: FakeSession;
  stream: (text: string) => void;
  /** Answer successfully. */
  finish: (text?: string, extra?: Record<string, unknown>) => void;
  /** Answer with an error result. */
  fail: (message: string) => void;
}

/**
 * Stand-in for the SDK's query(). Records sessions and messages, and answers on
 * demand. `interruptDelayMs` makes an interrupted turn linger, as a real one does.
 * Auto mode doesn't work with `modelsWithoutAuto`: Claude then goes back to asking.
 */
export function fakeQuery({
  interruptDelayMs = 0,
  setModelDelayMs = 0,
  unknownSessions = [] as string[],
  modelsWithoutAuto = [] as string[],
  commands = [] as Array<{ name: string; description: string; argumentHint?: string; aliases?: string[] }>,
} = {}) {
  const sessions: FakeSession[] = [];
  const calls: FakeCall[] = [];

  const query = ({ prompt, options }: { prompt: string | AsyncIterable<UserMessage>; options: FakeSession["options"] }) => {
    const out: Array<Record<string, unknown> | Error | null> = [];
    let wake: (() => void) | undefined;
    const push = (item: Record<string, unknown> | Error | null) => {
      out.push(item);
      wake?.();
    };
    const running: string[] = [];

    const session: FakeSession = {
      options,
      id: (options.resume as string) ?? `session-${sessions.length + 1}`,
      model: options.model as string | undefined,
      mode: options.permissionMode as string | undefined,
      effort: options.effort as string | undefined,
      interrupts: 0,
      closed: false,
      emit: push,
      backgroundTurn: (text) => {
        push({ type: "system", subtype: "init", session_id: session.id, permissionMode: session.mode });
        push(streamed(text));
        push({ type: "result", subtype: "success", result: text, num_turns: 1, duration_ms: 1, usage: {} });
      },
      crash: (message) => push(new Error(message)),
    };
    sessions.push(session);

    const autoWorks = () => !modelsWithoutAuto.includes(session.model ?? "");
    const enterMode = (mode: string) => {
      session.mode = mode;
      push({ type: "system", subtype: "status", status: null, permissionMode: mode });
    };
    if (session.mode === "auto" && !autoWorks()) session.mode = "default";

    const close = () => {
      session.closed = true;
      push(null);
    };
    (options.abortController as AbortController | undefined)?.signal.addEventListener("abort", close);

    const receive = ({ uuid = "", message }: UserMessage) => {
      if (unknownSessions.includes(options.resume as string)) {
        const error = `No conversation found with session ID: ${options.resume}`;
        push({ type: "result", subtype: "error_during_execution", is_error: true, errors: [error] });
        push(new Error(`Claude Code returned an error result: ${error}`));
        return;
      }
      running.push(uuid);
      push({ type: "system", subtype: "init", session_id: session.id, permissionMode: session.mode });
      const end = (result: Record<string, unknown>) => {
        const at = running.indexOf(uuid);
        if (at === -1) return; // already interrupted
        running.splice(at, 1);
        push({ type: "result", user_message_uuids: uuid ? [uuid] : undefined, num_turns: 1, duration_ms: 1, ...result });
      };
      calls.push({
        prompt: message.content,
        uuid,
        options,
        session,
        stream: (text) => push(streamed(text)),
        finish: (text = "ok", extra = {}) =>
          end({ subtype: "success", result: text, usage: { input_tokens: 10, output_tokens: 5 }, ...extra }),
        fail: (error) => end({ subtype: "error_during_execution", is_error: true, errors: [error] }),
      });
    };

    void (async () => {
      if (typeof prompt === "string") receive({ message: { content: prompt } });
      else for await (const message of prompt) receive(message);
    })();

    const messages = (async function* () {
      try {
        while (true) {
          while (out.length > 0) {
            const item = out.shift()!;
            if (item === null) return;
            if (item instanceof Error) throw item;
            yield item;
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
      } finally {
        session.closed = true;
      }
    })();

    return Object.assign(messages, {
      close,
      interrupt: async () => {
        session.interrupts++;
        const uuid = running[0];
        setTimeout(() => {
          const at = running.indexOf(uuid);
          if (at === -1) return;
          running.splice(at, 1);
          push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"], user_message_uuids: [uuid] });
        }, interruptDelayMs).unref();
      },
      setModel: async (model?: string) => {
        await new Promise((resolve) => setTimeout(resolve, setModelDelayMs));
        session.model = model;
        if (session.mode === "auto" && !autoWorks()) enterMode("default");
      },
      setPermissionMode: async (mode: string) => {
        if (mode === "auto" && !autoWorks()) throw new Error("auto mode unavailable for this model");
        enterMode(mode);
        return { mode };
      },
      applyFlagSettings: async ({ effortLevel }: { effortLevel?: string | null }) => {
        if (effortLevel !== undefined) session.effort = effortLevel;
      },
      supportedCommands: async () => commands.map((c) => ({ argumentHint: "", ...c })),
      supportedModels: async () => [
        { value: "default", displayName: "Default (recommended)", description: "", supportedEffortLevels: ["low", "high", "max"] },
        { value: "opus", displayName: "Opus 9", description: "", supportedEffortLevels: ["low", "high", "max"] },
        { value: "claude-opus-4-6", displayName: "Opus 4.6", description: "", supportedEffortLevels: ["low", "high"] },
        { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "" },
      ],
    });
  };

  /** Resolves once at least `count` user messages have reached Claude. */
  const started = async (count: number): Promise<FakeCall> => {
    await until(() => calls.length >= count, `message #${count} to reach Claude`);
    return calls[count - 1];
  };

  return { query: query as never, calls, sessions, started };
}

function streamed(text: string): Record<string, unknown> {
  return { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
}

export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
