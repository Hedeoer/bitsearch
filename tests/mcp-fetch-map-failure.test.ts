import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server/mcp/register-tools.js";
import { listRequestAttempts, listRequestLogs } from "../src/server/repos/log-repo.js";
import { importKeys, saveProviderConfig } from "../src/server/repos/provider-repo.js";
import { saveSystemSettings } from "../src/server/repos/settings-repo.js";
import { createSearchContext, jsonResponse, mockSearchFetch } from "./helpers/search-fixture.js";

type Context = ReturnType<typeof createSearchContext>;

async function connect(t: TestContext, context: Context) {
  const server = createMcpServer(context);
  const client = new Client({ name: "fetch-map-failure-test", version: "1.0.0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function artifactCount(context: Context): number {
  return (context.db.sqlite.prepare("SELECT COUNT(*) AS count FROM tool_result_artifacts").get() as { count: number }).count;
}

for (const [toolName, previewKey] of [["web_fetch", "content_preview"], ["web_map", "map_preview"]] as const) {
  test(`${toolName} returns an MCP error result and saves no artifact when every upstream attempt fails`, async (t) => {
    const context = createSearchContext(t);
    saveSystemSettings(context.db, { genericRoutingMode: "single_provider", genericProviderOrder: ["tavily"] });
    const calls = mockSearchFetch(t, () => jsonResponse({ detail: "upstream unavailable" }, 503));
    const client = await connect(t, context);

    const response = await client.callTool({ name: toolName, arguments: { url: "https://example.com/page" } });

    assert.equal(response.isError, true);
    assert.equal(calls.length, 2);
    const body = response.structuredContent as Record<string, unknown>;
    assert.equal(body.status, "failed");
    assert.equal(body.url, "https://example.com/page");
    assert.match(String(body.error), /upstream unavailable/);
    assert.equal(body[previewKey], undefined);
    assert.equal(body.result_id, undefined);
    assert.equal(body.result_uri, undefined);
    assert.equal(artifactCount(context), 0);

    const [log] = listRequestLogs(context.db, 10);
    assert.equal(log.toolName, toolName);
    assert.equal(log.status, "failed");
    assert.equal(log.attempts, 2);
    const attempts = listRequestAttempts(context.db, 10);
    assert.equal(attempts.length, 2);
    assert.ok(attempts.every((attempt) => attempt.status === "failed" && attempt.statusCode === 503));
  });
}

test("web_fetch returns an MCP error result for a Keenable page-level failure", async (t) => {
  const context = createSearchContext(t);
  context.db.sqlite.exec("UPDATE provider_configs SET enabled = 0 WHERE provider = 'tavily'");
  saveProviderConfig(context.db, "keenable", {
    enabled: true,
    baseUrl: "https://keenable.invalid",
    timeoutMs: 1000,
    apiFormat: null,
    encryptionKey: context.bootstrap.encryptionKey,
  });
  importKeys(context.db, "keenable", ["test-k1", "test-k2"], [], context.bootstrap.encryptionKey);
  saveSystemSettings(context.db, { genericRoutingMode: "single_provider", genericProviderOrder: ["keenable"] });
  mockSearchFetch(t, () => jsonResponse({ results: [{ status: "error", error: { code: "fetch_failed", status: 422, retryable: true } }] }));
  const client = await connect(t, context);

  const response = await client.callTool({ name: "web_fetch", arguments: { url: "https://example.com/page" } });

  assert.equal(response.isError, true);
  const body = response.structuredContent as Record<string, unknown>;
  assert.equal(body.status, "failed");
  assert.match(String(body.error), /fetch_failed/);
  assert.equal(body.result_id, undefined);
  assert.equal(artifactCount(context), 0);
});

for (const [toolName, previewKey, upstreamPayload] of [
  ["web_fetch", "content_preview", { results: [{ raw_content: "# Page\n\nBody" }] }],
  ["web_map", "map_preview", { base_url: "https://example.com", results: ["https://example.com/page"] }],
] as const) {
  test(`${toolName} still returns success and stores an artifact after a successful fetch`, async (t) => {
    const context = createSearchContext(t);
    saveSystemSettings(context.db, { genericRoutingMode: "single_provider", genericProviderOrder: ["tavily"] });
    mockSearchFetch(t, () => jsonResponse(upstreamPayload));
    const client = await connect(t, context);

    const response = await client.callTool({ name: toolName, arguments: { url: "https://example.com/page" } });

    assert.notEqual(response.isError, true);
    const body = response.structuredContent as Record<string, unknown>;
    assert.equal(body.status, undefined);
    assert.ok(body.result_id);
    assert.ok(body.result_uri);
    assert.ok(String(body[previewKey]).length > 0);
    assert.equal(artifactCount(context), 1);
    const [log] = listRequestLogs(context.db, 10);
    assert.equal(log.status, "success");
  });
}
