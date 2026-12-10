import assert from "node:assert/strict";
import test from "node:test";
import { ZoteroClient, ZoteroError } from "./zotero-client.js";

test("failed key inspection redacts the key from error fields and upstream detail", async () => {
  const originalFetch = globalThis.fetch;
  const token = "test-only-credential-do-not-use";
  globalThis.fetch = async () => new Response(JSON.stringify({ error: `Denied /keys/${token}` }), {
    status: 403, headers: { "Content-Type": "application/json" },
  });
  try {
    const client = new ZoteroClient("https://example.invalid", "example", token);
    await assert.rejects(client.get(`/keys/${token}`), (error: unknown) => {
      assert.ok(error instanceof ZoteroError);
      assert.equal(error.status, 403);
      assert.equal(error.path, "/keys/[REDACTED]");
      assert.equal(error.detail.error, "Denied /keys/[REDACTED]");
      assert.ok(!String(error).includes(token));
      assert.ok(!JSON.stringify(error).includes(token));
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
