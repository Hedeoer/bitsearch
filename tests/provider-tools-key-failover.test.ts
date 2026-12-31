import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server/mcp/register-tools.js";
import { listRequestAttempts, listRequestLogs } from "../src/server/repos/log-repo.js";
import { createSearchContext, jsonResponse, mockSearchFetch } from "./helpers/search-fixture.js";

type Context = ReturnType<typeof createSearchContext>;

const CRAWL_RESPONSE = {
  base_url: "https://example.com",
  results: [{ url: "https://example.com/a", raw_content: "Page A" }],
};

async function connect(t: TestContext, context: Context) {
  const server = createMcpServer(context);
  const client = new Client({ name: "provider-tools-failover-test", version: "1.0.0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function firstKeyFails(status: number) {
  return (_url: string, init?: RequestInit) =>
    new Headers(init?.headers).get("authorization") === "Bearer test-key-1"
      ? jsonResponse({ detail: { error: "first key failed" } }, status)
      : jsonResponse(CRAWL_RESPONSE);
}

for (const [status, errorType] of [[401, "http_error"], [432, "rate_limit"], [433, "rate_limit"]] as const) {
  test(`tavily_crawl rotates to the next Tavily key on HTTP ${status}`, async (t) => {
    const context = createSearchContext(t);
    const calls = mockSearchFetch(t, firstKeyFails(status));
    const client = await connect(t, context);

    const response = await client.callTool({ name: "tavily_crawl", arguments: { url: "https://example.com" } });

    assert.notEqual(response.isError, true);
    assert.equal(calls.length, 2);
    const body = response.structuredContent as Record<string, unknown>;
    assert.equal(body.status, undefined);
    assert.equal(body.total_items, 1);
    assert.ok(body.result_id);
    const [log] = listRequestLogs(context.db, 10);
    assert.equal(log.toolName, "tavily_crawl");
    assert.equal(log.status, "success");
    assert.equal(log.attempts, 2);
    const attempts = listRequestAttempts(context.db, 10).sort((a, b) => a.attemptNo - b.attemptNo);
    assert.deepEqual(
      attempts.map((attempt) => [attempt.status, attempt.statusCode, attempt.errorType]),
      [["failed", status, errorType], ["success", 200, null]],
    );
  });
}

test("tavily_crawl still stops after one key on a non-retryable HTTP 400", async (t) => {
  const context = createSearchContext(t);
  const calls = mockSearchFetch(t, () => jsonResponse({ detail: { error: "invalid request" } }, 400));
  const client = await connect(t, context);

  const response = await client.callTool({ name: "tavily_crawl", arguments: { url: "https://example.com" } });

  assert.equal(calls.length, 1);
  assert.equal((response.structuredContent as Record<string, unknown>).status, "failed");
  assert.equal(listRequestLogs(context.db, 10)[0].status, "failed");
});
