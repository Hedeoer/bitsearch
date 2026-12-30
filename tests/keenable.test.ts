import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabase } from "../src/server/db/database.js";
import { HttpRequestError } from "../src/server/lib/http.js";
import { createMcpServer } from "../src/server/mcp/register-tools.js";
import { classifyErrorType, isFailoverError } from "../src/server/providers/fetch-router.js";
import { keenableSearch } from "../src/server/providers/keenable-client.js";
import { listActivityItems } from "../src/server/repos/activity-repo.js";
import { listRequestAttempts, listRequestLogs } from "../src/server/repos/log-repo.js";
import { getCandidateKeys, getProviderConfig, importKeys, saveProviderConfig } from "../src/server/repos/provider-repo.js";
import { listManagedKeys } from "../src/server/repos/key-pool-repo.js";
import { getSystemSettings, saveSystemSettings } from "../src/server/repos/settings-repo.js";
import { getToolSurfaceSnapshot } from "../src/server/services/tool-surface-service.js";
import { syncKeyQuotas, testKeys } from "../src/server/services/key-pool-service.js";
import { createSearchContext, jsonResponse, llmResponse, mockSearchFetch, TAVILY_RESPONSE } from "./helpers/search-fixture.js";

const BASE_URL = "https://keenable.invalid";
const PAGE = "https://evidence.invalid/page";
const USAGE = { sku: "search.pro", amount: 1, credits: 2, paid: true, credits_remaining: 98 };
const searchResponse = (...urls: string[]) => jsonResponse({
  results: urls.map((url) => ({ url, title: "Keenable evidence", snippet: "Quoted evidence" })), usage: USAGE,
});
const keyHeader = (init?: RequestInit) => new Headers(init?.headers).get("x-api-key");
const requestBody = (init?: RequestInit) => JSON.parse(String(init?.body));

function configure(context: ReturnType<typeof createSearchContext>, provider: "keenable" | "firecrawl", ...keys: string[]) {
  const baseUrl = provider === "keenable" ? BASE_URL : "https://firecrawl.invalid/v2";
  saveProviderConfig(context.db, provider, {
    enabled: true, baseUrl, timeoutMs: 1000, apiFormat: null, encryptionKey: context.bootstrap.encryptionKey,
  });
  importKeys(context.db, provider, keys, [], context.bootstrap.encryptionKey);
}

async function connect(t: TestContext, context: ReturnType<typeof createSearchContext>) {
  const server = createMcpServer(context);
  const client = new Client({ name: "keenable-test", version: "1.0.0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

function payload(response: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  return JSON.parse(String((response.content as Array<{ text: string }>)[0]?.text ?? "{}"));
}

test("Keenable defaults to disabled and legacy routing keeps its main search and strict generic provider", (t) => {
  const context = createSearchContext(t);
  const fresh = createDatabase(context.bootstrap);
  t.after(() => fresh.sqlite.close());
  assert.equal(getProviderConfig(fresh, "keenable")?.baseUrl, "https://api.keenable.ai");
  assert.equal(getProviderConfig(fresh, "keenable")?.enabled, false);
  assert.deepEqual(getSystemSettings(fresh).genericProviderOrder, ["tavily", "firecrawl", "keenable"]);
  context.db.sqlite.prepare("INSERT INTO system_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("fetch_mode", JSON.stringify("strict_firecrawl"), context.db.now());
  assert.deepEqual(getSystemSettings(context.db).genericProviderOrder, ["firecrawl"]);
  configure(context, "keenable", "test-k");
  assert.equal(getSystemSettings(context.db).searchUpstreamOrder, undefined);
  assert.equal(getSystemSettings(context.db).searchUpstreamMode, "llm_first");
  assert.ok(!getToolSurfaceSnapshot(context).exposedTools.includes("web_fetch"));
  saveSystemSettings(context.db, { genericRoutingMode: "ordered_failover", genericProviderOrder: ["firecrawl", "tavily"] });
  assert.deepEqual(getSystemSettings(context.db).genericProviderOrder, ["firecrawl", "tavily", "keenable"]);
});

test("Keenable Search rejects missing credentials and honors the configured timeout", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init?: RequestInit) => {
    calls++;
    assert.equal(url, BASE_URL + "/v1/search");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(keyHeader(init), "test-k");
    assert.deepEqual(requestBody(init), { query: "query", mode: "pro", max_results: 10 });
    await new Promise<void>((resolve) => init?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    throw init?.signal?.reason;
  });
  const config = { apiKey: " ", baseUrl: BASE_URL + "/", timeoutMs: 5 };
  await assert.rejects(keenableSearch(config, "query", 20), /requires an API key/);
  assert.equal(calls, 0);
  const timer = setTimeout(() => {}, 250);
  try {
    await assert.rejects(keenableSearch({ ...config, apiKey: "test-k" }, "query", 20), { name: "TimeoutError" });
    assert.equal(calls, 1);
  } finally { clearTimeout(timer); }
});

test("HTTP 402 is a retryable quota failure only for Keenable", () => {
  const error = new HttpRequestError("Quota exhausted", 402);
  assert.equal(isFailoverError(error, "keenable").retryable, true);
  assert.equal(classifyErrorType(error, "keenable"), "quota_exhausted");
  for (const provider of ["tavily", "firecrawl"] as const) {
    assert.equal(isFailoverError(error, provider).retryable, false);
    assert.equal(classifyErrorType(error, provider), "http_error");
  }
});

test("Keenable manual key checks work with routing disabled and skip disabled keys", async (t) => {
  const context = createSearchContext(t);
  const { db, bootstrap } = context;
  configure(context, "keenable", "test-k", "disabled-test-k");
  const managed = () => listManagedKeys(db, { provider: "keenable", status: "all", tag: "", query: "" }, bootstrap.encryptionKey);
  const disabledKey = managed().find((key) => key.maskedValue !== "test-k");
  assert.ok(disabledKey);
  db.sqlite.prepare("UPDATE provider_keys SET enabled = 0 WHERE id = ?").run(disabledKey.id);
  db.sqlite.exec("UPDATE provider_configs SET enabled = 0 WHERE provider = 'keenable'");
  saveSystemSettings(db, { genericRoutingMode: "single_provider", genericProviderOrder: ["keenable"] });
  const balance = { amount: 12.5, currency: "USD" };
  let billingAvailable = true;
  const calls = mockSearchFetch(t, (url, init) => {
    assert.equal(keyHeader(init), "test-k");
    if (url === BASE_URL + "/v1/search") {
      assert.deepEqual(requestBody(init), { query: "Keenable API documentation", mode: "pro", max_results: 1 });
      return searchResponse(PAGE);
    }
    assert.equal(url, BASE_URL + "/v1/billing");
    assert.equal(init?.method, "GET");
    return billingAvailable ? jsonResponse({ account: { balance: { available: balance } } }) : jsonResponse({}, 403);
  });
  assert.deepEqual(await testKeys(context, "keenable", [disabledKey.id]), { updated: 0, failed: 0 });
  assert.deepEqual(await syncKeyQuotas(context, "keenable", [disabledKey.id]), { updated: 0, failed: 0 });
  assert.equal(calls.length, 0);
  assert.deepEqual(await testKeys(context, "keenable", managed().map((key) => key.id)), { updated: 1, failed: 0 });
  assert.deepEqual(listRequestLogs(db, 10)[0].metadata.usage, USAGE);
  const checkedKey = () => managed().find((key) => key.enabled);
  assert.deepEqual(await syncKeyQuotas(context, "keenable", []), { updated: 1, failed: 0 });
  assert.deepEqual(checkedKey()?.quota?.keenable, { balance });
  billingAvailable = false;
  assert.deepEqual(await syncKeyQuotas(context, "keenable", []), { updated: 0, failed: 1 });
  assert.deepEqual(checkedKey()?.quota?.keenable, { balance: null });
  assert.equal(checkedKey()?.healthStatus, "healthy");
  assert.equal(getProviderConfig(db, "keenable")?.enabled, false);
  assert.ok(!getToolSurfaceSnapshot(context).exposedTools.includes("web_fetch"));
  assert.equal(calls.length, 3);
});

test("main search rotates Keenable keys on 402, skips cooling keys, and keeps excerpts and usage", async (t) => {
  const context = createSearchContext(t);
  configure(context, "keenable", "test-k1", "test-k2");
  const { db, bootstrap } = context;
  const before = getCandidateKeys(db, "keenable", bootstrap.encryptionKey);
  saveSystemSettings(db, { searchUpstreamOrder: ["keenable", "tavily", "search_engine"] });
  const keysUsed: Array<string | null> = [];
  mockSearchFetch(t, (url, init) => {
    assert.equal(url, BASE_URL + "/v1/search");
    assert.deepEqual(requestBody(init), { query: "query", mode: "pro", max_results: 10 });
    keysUsed.push(keyHeader(init));
    return keysUsed.length === 1 ? jsonResponse({ code: "quota" }, 402) : searchResponse(PAGE);
  });
  const client = await connect(t, context);
  const search = () => client.callTool({ name: "web_search", arguments: { query: "query" } });
  const answer = payload(await search());
  assert.match(String(answer.content), /Quoted evidence/);
  assert.equal(answer.sources_count, 1);
  assert.ok(answer.result_id);
  const [log] = listRequestLogs(db, 10);
  assert.equal(log.finalProvider, "keenable");
  assert.deepEqual(log.providerOrder, ["keenable", "tavily", "search_engine"]);
  assert.deepEqual(log.metadata.usage, [{ attemptNo: 2, provider: "keenable", usage: USAGE }]);
  assert.equal(listRequestAttempts(db, 10).find((attempt) => attempt.attemptNo === 1)?.errorType, "quota_exhausted");
  assert.deepEqual(getCandidateKeys(db, "keenable", bootstrap.encryptionKey).map((key) => key.id), [before[1].id]);
  await search();
  assert.deepEqual(keysUsed, [before[0].secret, before[1].secret, before[1].secret]);
  db.now = () => "2026-10-16T00:01:01.000Z";
  assert.equal(getCandidateKeys(db, "keenable", bootstrap.encryptionKey).length, 2);
});

for (const state of ["empty", "exhausted", "disabled", "no_key"] as const) {
  test("main search fails over from Keenable when " + state, async (t) => {
    const context = createSearchContext(t);
    configure(context, "keenable", ...(state === "no_key" ? [] : ["test-k1", "test-k2"]));
    if (state === "disabled") context.db.sqlite.exec("UPDATE provider_configs SET enabled = 0 WHERE provider = 'keenable'");
    saveSystemSettings(context.db, { searchUpstreamOrder: ["keenable", "tavily", "search_engine"] });
    const calls = mockSearchFetch(t, (url) => url.startsWith(BASE_URL)
      ? state === "exhausted" ? jsonResponse({}, 402) : searchResponse()
      : jsonResponse(TAVILY_RESPONSE));
    const client = await connect(t, context);
    const answer = payload(await client.callTool({ name: "web_search", arguments: { query: state } }));
    assert.equal(answer.content, TAVILY_RESPONSE.answer);
    const keenableAttempts = state === "exhausted" ? 2 : state === "empty" ? 1 : 0;
    assert.deepEqual(calls, [...Array<string>(keenableAttempts).fill(BASE_URL + "/v1/search"), "https://tavily.invalid/search"]);
  });
}

test("extra sources skip the main provider, reject invalid counts and request only the deficit", async (t) => {
  const context = createSearchContext(t);
  configure(context, "keenable", "test-k1", "test-k2");
  configure(context, "firecrawl", "test-f");
  saveSystemSettings(context.db, { searchUpstreamOrder: ["tavily"], genericRoutingMode: "ordered_failover", genericProviderOrder: ["keenable", "tavily", "firecrawl"] });
  const count: number[] = [];
  const retryKey = getCandidateKeys(context.db, "keenable", context.bootstrap.encryptionKey)[0].secret;
  const calls = mockSearchFetch(t, (url, init) => {
    if (url.startsWith("https://tavily.invalid")) return jsonResponse(TAVILY_RESPONSE);
    if (url.startsWith(BASE_URL)) {
      count.push(requestBody(init).max_results);
      if (keyHeader(init) === retryKey) return jsonResponse({}, 402);
      return searchResponse(PAGE, "https://evidence.invalid/new");
    }
    count.push(requestBody(init).limit);
    return jsonResponse({ creditsUsed: 1, data: { web: [{ url: "https://evidence.invalid/last" }] } });
  });
  const client = await connect(t, context);
  const search = (extra_sources: number) => client.callTool({ name: "web_search", arguments: { query: "query", extra_sources } });
  for (const invalid of [-1, 0.5, 11]) assert.equal((await search(invalid)).isError, true);
  assert.equal(calls.length, 0);
  assert.equal(payload(await search(2)).sources_count, 3);
  assert.deepEqual(count, [2, 2, 1]);
  assert.deepEqual(calls.map((url) => new URL(url).hostname), ["tavily.invalid", "keenable.invalid", "keenable.invalid", "firecrawl.invalid"]);
  const [log] = listRequestLogs(context.db, 10);
  assert.equal(log.metadata.extraSourcesCollected, 2);
  assert.deepEqual(log.metadata.usage, [
    { attemptNo: 3, provider: "keenable", usage: USAGE },
    { attemptNo: 4, provider: "firecrawl", usage: { credits: 1 } },
  ]);
  assert.equal(listActivityItems(context.db, { page: 1, pageSize: 10, sortBy: "created_at", sortDir: "desc", onlyFallback: true }).total, 0);
});

for (const extraSources of [1, 3]) {
  test("extra sources stop when full and return partial results when short for target " + extraSources, async (t) => {
    const context = createSearchContext(t);
    configure(context, "keenable", "test-k1", "test-k2");
    saveSystemSettings(context.db, { searchUpstreamMode: "llm_only", genericRoutingMode: "ordered_failover", genericProviderOrder: ["keenable", "tavily", "firecrawl"] });
    const calls = mockSearchFetch(t, (url, init) => {
      if (url.startsWith(BASE_URL)) return searchResponse(PAGE);
      if (url.includes("llm.invalid")) return llmResponse("Discovery result");
      assert.equal(requestBody(init).max_results, extraSources - 1);
      return jsonResponse({ ...TAVILY_RESPONSE, results: [...TAVILY_RESPONSE.results, ...TAVILY_RESPONSE.results] });
    });
    const client = await connect(t, context);
    const response = payload(await client.callTool({ name: "web_search", arguments: { query: "query", extra_sources: extraSources } }));
    assert.equal(response.sources_count, 1);
    assert.equal(calls.length, extraSources === 1 ? 2 : 3);
    assert.equal(listRequestLogs(context.db, 10)[0].metadata.extraSourcesCollected, 1);
  });
}

test("Keenable can supply extra sources as the only available generic provider", async (t) => {
  const context = createSearchContext(t);
  configure(context, "keenable", "test-k");
  saveSystemSettings(context.db, { searchUpstreamMode: "llm_only" });
  context.db.sqlite.exec("UPDATE provider_configs SET enabled = 0 WHERE provider = 'tavily'");
  const calls = mockSearchFetch(t, (url, init) => {
    if (url.includes("llm.invalid")) return llmResponse("Discovery result");
    assert.equal(url, BASE_URL + "/v1/search");
    assert.deepEqual(requestBody(init), { query: "query", mode: "pro", max_results: 1 });
    return searchResponse(PAGE);
  });
  const client = await connect(t, context);
  const response = payload(await client.callTool({ name: "web_search", arguments: { query: "query", extra_sources: 1 } }));
  assert.equal(response.sources_count, 1);
  assert.equal(calls.length, 2);
});

test("Keenable alone exposes Fetch with raw Markdown, pagination, usage and upstream truncation", async (t) => {
  const context = createSearchContext(t);
  configure(context, "keenable", "test-k");
  context.db.sqlite.exec("UPDATE provider_configs SET enabled = 0 WHERE provider = 'tavily'");
  saveSystemSettings(context.db, { mcpResultBudget: { firstResponseChars: 35, pageChars: 50, hardResponseChars: 100 } });
  const markdown = "# Page\n\n" + "- **Exact Markdown**\n".repeat(15);
  const calls = mockSearchFetch(t, (url, init) => {
    assert.equal(url, BASE_URL + "/v1/fetch");
    assert.equal(keyHeader(init), "test-k");
    assert.deepEqual(requestBody(init), { urls: [PAGE], content: { max_chars: 50_000 }, retrieval: { max_age_hours: 0 } });
    return jsonResponse({ results: [{ status: "ok", content: markdown, truncated: true, total_chars: 75_000, usage: USAGE }] });
  });
  const client = await connect(t, context);
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(tools.includes("web_fetch"));
  assert.ok(!tools.includes("web_map") && !tools.some((name) => name.includes("keenable")));
  const response = payload(await client.callTool({ name: "web_fetch", arguments: { url: PAGE } }));
  assert.equal(response.truncated, true);
  const [log] = listRequestLogs(context.db, 10);
  assert.equal(log.finalProvider, "keenable");
  assert.deepEqual(log.metadata.usage, USAGE);
  assert.equal(log.metadata.upstreamTotalChars, 75_000);
  assert.equal(log.resultPreview, markdown.slice(0, 280));
  let text = String(response.content_preview);
  let cursor = response.next_cursor;
  assert.ok(cursor);
  while (cursor) {
    const page = payload(await client.callTool({ name: "get_result_page", arguments: { result_id: response.result_id, cursor } }));
    text += String(page.text);
    cursor = page.next_cursor;
  }
  assert.equal(text, markdown);
  const manifest = await client.readResource({ uri: String(response.result_uri) });
  assert.deepEqual(JSON.parse(String(manifest.contents[0].text)).summary, {
    url: PAGE, content_chars: markdown.length, upstream_truncated: true, upstream_total_chars: 75_000,
  });
  assert.equal(calls.length, 1);
});

for (const [status, pageError, retryable, attempts] of [[402, false, false, 2], [502, true, true, 2], [502, true, false, 1], [422, true, true, 1]] as const) {
  test("Fetch respects Keenable HTTP and page error classification " + [status, pageError, retryable].join("/"), async (t) => {
    const context = createSearchContext(t);
    configure(context, "keenable", "test-k1", "test-k2");
    saveSystemSettings(context.db, { genericRoutingMode: "single_provider", genericProviderOrder: ["keenable"] });
    const calls = mockSearchFetch(t, () => pageError
      ? jsonResponse({ results: [{ status: "error", error: { code: "fetch_failed", status, retryable } }] })
      : jsonResponse({}, status));
    const client = await connect(t, context);
    const response = await client.callTool({ name: "web_fetch", arguments: { url: PAGE } });
    assert.equal(response.isError, true);
    const body = response.structuredContent as Record<string, unknown>;
    assert.equal(body.status, "failed");
    assert.equal(body.result_id, undefined);
    assert.match(String(body.error), /^Extraction failed: /);
    assert.equal(calls.length, attempts);
    assert.equal(listRequestLogs(context.db, 10)[0].status, "failed");
  });
}
