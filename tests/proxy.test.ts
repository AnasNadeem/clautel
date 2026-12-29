import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import proxy from "../proxy/src/worker.js";

// The license server runs on Cloudflare; here Dodo and the KV store are stand-ins.
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const privateKeyHex = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("hex");
const realFetch = globalThis.fetch;

function env(bindings: Record<string, unknown> = {}) {
  return {
    DODO_BASE_URL: "https://dodo.test",
    ED25519_PRIVATE_KEY_HEX: privateKeyHex,
    LICENSE_KV: { get: async (key: string) => bindings[key] ?? null, put: async () => {}, delete: async () => {} },
  } as unknown as Parameters<typeof proxy.fetch>[1];
}

async function validate(dodoStatus: number, dodoBody: unknown, bindings?: Record<string, unknown>) {
  let asked = 0;
  globalThis.fetch = (async () => { asked++; return new Response(JSON.stringify(dodoBody), { status: dodoStatus }); }) as typeof fetch;
  const request = new Request("https://license.test/validate", {
    method: "POST",
    body: JSON.stringify({ license_key: "key", license_key_instance_id: "lki_1" }),
  });
  const res = await proxy.fetch(request, env(bindings));
  return { status: res.status, body: (await res.json()) as any, asked };
}

function assertSigned(body: any) {
  const signed = crypto.verify(null, Buffer.from(JSON.stringify(body.token)), publicKey, Buffer.from(body.signature, "base64"));
  assert.ok(signed, "the token should be signed");
}

describe("license server /validate", () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  it("accepts a license Dodo calls valid", async () => {
    const { status, body } = await validate(200, { valid: true });
    assert.equal(status, 200);
    assert.equal(body.token.status, "active");
    assert.equal(body.token.instanceId, "lki_1");
    assertSigned(body);
  });

  it("rejects a license Dodo calls invalid, although Dodo answers 200", async () => {
    const { status, body } = await validate(200, { valid: false });
    assert.equal(status, 403);
    assert.equal(body.token.status, "invalid");
    assertSigned(body);
  });

  it("reports a server problem, not a verdict, for an answer it doesn't know", async () => {
    for (const [code, answer] of [[200, {}], [200, { valid: "yes" }], [500, {}]] as const) {
      const { status, body } = await validate(code, answer);
      assert.equal(status, 502);
      assert.equal(body.token, undefined);
    }
  });

  it("rejects a key that is active on another machine without asking Dodo", async () => {
    const { status, body, asked } = await validate(200, { valid: true }, { "license:key": { instanceId: "lki_2" } });
    assert.equal(status, 403);
    assert.equal(body.token.status, "invalid");
    assert.equal(asked, 0);
  });
});
