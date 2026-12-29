import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resendMessages } from "../src/telegram.js";

const delivered = { ok: true, result: { message_id: 1 } };

/** Answers each attempt with the next reply; an Error is thrown, like a network failure. */
function server(...replies: unknown[]) {
  let attempts = 0;
  const call = async () => {
    const reply = replies[attempts++];
    if (reply instanceof Error) throw reply;
    return reply as never;
  };
  return { call, attempts: () => attempts };
}

const send = (replies: ReturnType<typeof server>, method = "sendMessage") =>
  resendMessages([1, 1])(replies.call as never, method as never, {} as never, undefined);

describe("resendMessages", () => {
  it("sends a message again after a network failure and a rate limit", async () => {
    const telegram = server(new Error("offline"), { ok: false, error_code: 429, parameters: { retry_after: 0.001 } }, delivered);
    assert.deepEqual(await send(telegram), delivered);
  });

  it("gives up in the end", async () => {
    const telegram = server(new Error("1"), new Error("2"), new Error("3"), delivered);
    await assert.rejects(send(telegram), /3/);
  });

  it("doesn't repeat a message that Telegram refused, or other requests", async () => {
    const refused = { ok: false, error_code: 400, description: "Bad Request" };
    const telegram = server(refused, delivered);
    assert.deepEqual(await send(telegram), refused);
    const drafts = server(new Error("offline"), delivered);
    await assert.rejects(send(drafts, "sendMessageDraft"), /offline/);
    assert.equal(drafts.attempts(), 1);
  });
});
