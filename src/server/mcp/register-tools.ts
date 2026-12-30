import {
  McpServer,
  ResourceTemplate,
  type RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { nanoid } from "nanoid";
import {
  type GenericRoutingSnapshot,
  type SearchUpstreamMode,
  type SearchUpstreamProvider,
  REMOTE_PROVIDERS,
  SEARCH_ENGINE_PROVIDER,
  type ToolSurfaceSnapshot,
} from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import { MCP_INSTRUCTIONS } from "./instructions.js";
import {
  insertAttemptLogs,
  insertRequestLog,
} from "../repos/log-repo.js";
import {
  getCandidateKeys,
  getProviderConfig,
  markKeyUsage,
} from "../repos/provider-repo.js";
import { getSearchSession, saveSearchSession } from "../repos/search-repo.js";
import {
  getSystemSettings,
  saveSystemSetting,
} from "../repos/settings-repo.js";
import { mergeSources } from "../lib/source-utils.js";
import { listSearchEngineModels } from "../providers/search-engine-client.js";
import {
  tavilyExtract,
  tavilyMap,
  tavilySearch,
} from "../providers/tavily-client.js";
import {
  firecrawlMap,
  firecrawlScrape,
  firecrawlSearch,
} from "../providers/firecrawl-client.js";
import { keenableFetch, keenableSearch } from "../providers/keenable-client.js";
import { classifyErrorType, isFailoverError, keyCooldownMs, runWithKeyPool } from "../providers/fetch-router.js";
import { processPlanningPhase } from "../services/planning-engine.js";
import {
  requireSearchEngineConfig,
} from "../services/search-engine-service.js";
import {
  resolveUpstreamOrder,
  upstreamProvider,
  type SearchUsage,
  runUpstreamSearch,
  UpstreamSearchError,
  type UpstreamSearchOutcome,
  type SearchAttemptLog,
} from "../services/search-upstream-service.js";
import {
  getCurrentGenericRoutingSnapshot,
  getToolSurfaceSnapshot,
} from "../services/tool-surface-service.js";
import { registerProviderTools } from "./provider-tools.js";
import {
  budgetedToolJsonResult,
  getResultPage,
  readArtifactResource,
  readResultBudget,
  saveArtifact,
  toolErrorResult,
  toolJsonResult,
} from "./result-artifacts.js";

export interface McpRuntime {
  server: McpServer;
  registeredTools: Map<string, RegisteredTool>;
  conditionalTools: Map<string, RegisteredTool>;
  syncToolSurface(nextToolSurface: ToolSurfaceSnapshot): void;
}

function logSearchRequest(
  context: AppContext,
  routing: GenericRoutingSnapshot,
  payload: {
    toolName: string;
    targetUrl?: string | null;
    status: "success" | "failed";
    startedAt: number;
    errorSummary?: string | null;
    inputJson?: Record<string, unknown>;
    resultPreview?: string | null;
    messages?: Array<{ role: string; content: string }> | null;
    metadata?: Record<string, unknown>;
    finalProvider: string | null;
    finalKeyFingerprint?: string | null;
    searchUpstreamMode: SearchUpstreamMode;
    searchUpstreamOrder?: SearchUpstreamProvider[];
    attemptLogs: SearchAttemptLog[];
  },
): void {
  const requestId = nanoid();
  insertRequestLog(context.db, {
    id: requestId,
    toolName: payload.toolName,
    targetUrl: payload.targetUrl ?? null,
    strategy: payload.searchUpstreamOrder ? "ordered" : payload.searchUpstreamMode,
    finalProvider: payload.finalProvider,
    finalKeyFingerprint: payload.finalKeyFingerprint ?? null,
    attempts: payload.attemptLogs.length,
    status: payload.status,
    durationMs: Date.now() - payload.startedAt,
    errorSummary: payload.errorSummary ?? null,
    inputJson: payload.inputJson ?? null,
    resultPreview: payload.resultPreview ?? null,
    messages: payload.messages ?? null,
    providerOrder: resolveUpstreamOrder(payload.searchUpstreamMode, payload.searchUpstreamOrder).map(upstreamProvider),
    metadata: {
      genericRoutingMode: routing.mode,
      requestedProviderOrder: routing.requestedProviderOrder,
      effectiveProviderOrder: routing.effectiveProviderOrder,
      ...(payload.metadata ?? {}),
    },
  });
  insertAttemptLogs(context.db, payload.attemptLogs.map((attempt) => ({
    ...attempt,
    requestLogId: requestId,
  })));
}

async function getExtraSources(
  context: AppContext,
  routing: GenericRoutingSnapshot,
  query: string,
  count: number,
  primarySources: Array<Record<string, unknown>>,
  attemptLogs: SearchAttemptLog[],
  recordedUsage: SearchUsage[],
) {
  const results: Array<Record<string, unknown>> = [];
  if (count === 0) return results;

  const usedProviders = new Set(attemptLogs.filter((attempt) => attempt.keyFingerprint).map((attempt) => attempt.provider));
  const seen = new Set(primarySources.map((source) => source.url));
  for (const provider of routing.effectiveProviderOrder) {
    if (usedProviders.has(provider)) continue;
    const config = getProviderConfig(context.db, provider);
    if (!config?.enabled) continue;
    for (const key of getCandidateKeys(context.db, provider, context.bootstrap.encryptionKey)) {
      const startedAt = Date.now();
      const attempt = {
        provider,
        keyFingerprint: key.fingerprint,
        providerBaseUrl: config.baseUrl,
        attemptNo: attemptLogs.length + 1,
      };
      try {
        const client = { apiKey: key.secret, baseUrl: config.baseUrl, timeoutMs: config.timeoutMs };
        const search = provider === "tavily" ? tavilySearch : provider === "firecrawl" ? firecrawlSearch : keenableSearch;
        const { results: sources, usage } = await search(client, query, count - results.length);
        if (usage) recordedUsage.push({ attemptNo: attempt.attemptNo, provider, usage });
        markKeyUsage(context.db, key.id, 200, null);
        attemptLogs.push({ ...attempt, status: "success", statusCode: 200, errorType: null, errorSummary: null, durationMs: Date.now() - startedAt });
        for (const source of sources) {
          if (!source.url || seen.has(source.url)) continue;
          results.push(source);
          seen.add(source.url);
          if (results.length === count) return results;
        }
        break;
      } catch (error) {
        const failure = isFailoverError(error, provider);
        markKeyUsage(context.db, key.id, failure.statusCode, failure.message, keyCooldownMs(provider, failure.retryable));
        attemptLogs.push({
          ...attempt,
          status: "failed",
          statusCode: failure.statusCode,
          errorType: classifyErrorType(error, provider),
          errorSummary: failure.message,
          durationMs: Date.now() - startedAt,
        });
        if (!failure.retryable) break;
      }
    }
  }
  return results;
}

async function buildWebFetchResult(context: AppContext, url: string) {
  const routing = getCurrentGenericRoutingSnapshot(context, "web_fetch");
  const result = await runWithKeyPool(
    context,
    routing,
    "web_fetch",
    url,
    { url },
    async (provider, secret, input, timeoutMs) => {
      const config = getProviderConfig(context.db, provider);
      const client = { apiKey: secret, baseUrl: config?.baseUrl ?? "", timeoutMs };
      if (provider === "keenable") return keenableFetch(client, input.url);
      const extract = provider === "tavily" ? tavilyExtract : firecrawlScrape;
      return { content: (await extract(client, input.url)) ?? "", upstreamTruncated: false, upstreamTotalChars: null, usage: null };
    },
    (result) => ({
      preview: result.content,
      metadata: {
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.upstreamTruncated ? { upstreamTruncated: true, upstreamTotalChars: result.upstreamTotalChars } : {}),
      },
    }),
  );
  return result.ok && result.data
    ? { ...result.data, ok: true as const }
    : { ok: false as const, error: result.error ?? "Upstream fetch failed" };
}

async function buildWebMapResult(
  context: AppContext,
  input: {
    url: string;
    instructions: string;
    maxDepth: number;
    maxBreadth: number;
    limit: number;
    timeout: number;
  },
) {
  const routing = getCurrentGenericRoutingSnapshot(context, "web_map");
  const result = await runWithKeyPool(
    context,
    routing,
    "web_map",
    input.url,
    input,
    async (provider, secret, value, timeoutMs) => {
      const config = getProviderConfig(context.db, provider);
      if (provider === "tavily") {
        return tavilyMap(
          { apiKey: secret, baseUrl: config?.baseUrl ?? "", timeoutMs },
          value,
        );
      }
      return firecrawlMap(
        { apiKey: secret, baseUrl: config?.baseUrl ?? "", timeoutMs },
        {
          url: value.url,
          instructions: value.instructions,
          limit: value.limit,
        },
      );
    },
  );
  return result.ok
    ? { ok: true as const, content: result.data ?? "" }
    : { ok: false as const, error: result.error ?? "Upstream map failed" };
}

function trackTool(
  registeredTools: Map<string, RegisteredTool>,
  conditionalTools: Map<string, RegisteredTool>,
  tool: RegisteredTool,
  toolName: string,
): void {
  registeredTools.set(toolName, tool);
  conditionalTools.set(toolName, tool);
}

export function createMcpRuntime(context: AppContext): McpRuntime {
  const server = new McpServer(
    {
      name: "bitsearch",
      version: "0.1.0",
    },
    {
      instructions: MCP_INSTRUCTIONS,
      capabilities: {
      },
    },
  );
  const registeredTools = new Map<string, RegisteredTool>();
  const conditionalTools = new Map<string, RegisteredTool>();

  server.registerResource(
    "tool-result-artifact",
    new ResourceTemplate("bitsearch://results/{id}", { list: undefined }),
    {
      title: "Tool Result Artifact",
      description: "Read a stored BitSearch MCP tool result by URI.",
      mimeType: "application/json",
    },
    (uri) => readArtifactResource(context, uri),
  );

  const getResultPageTool = server.registerTool(
    "get_result_page",
    {
      description: "Read one bounded page from a stored large BitSearch MCP tool result. Use result_id and next_cursor returned by prior tool calls.",
      inputSchema: z.object({
        result_id: z.string(),
        cursor: z.string().optional().default(""),
        item_index: z.number().int().min(0).optional(),
        max_items: z.number().int().min(1).max(100).optional().default(20),
        max_chars: z.number().int().min(1_000).max(1_000_000).optional(),
      }),
    },
    async ({ result_id, cursor = "", item_index, max_items = 20, max_chars }) => {
      const page = getResultPage(context, {
        resultId: result_id,
        cursor: cursor || undefined,
        itemIndex: item_index,
        maxItems: max_items,
        maxChars: max_chars,
      });
      if (!page) {
        return toolErrorResult("result_not_found_or_expired", { result_id });
      }
      return toolJsonResult(page);
    },
  );

  registeredTools.set("get_result_page", getResultPageTool);

  const webSearchTool = server.registerTool(
    "web_search",
    {
      description: "Performs a deep web search and returns a bounded answer preview plus result_id/result_uri pagination metadata. Optionally requests 0 to 10 additional unique sources.",
      inputSchema: z.object({
        query: z.string(),
        platform: z.string().optional().default(""),
        model: z.string().optional().default(""),
        extra_sources: z.number().int().min(0).max(10).optional().default(0),
      }),
    },
    async ({ query, platform = "", model = "", extra_sources = 0 }) => {
      const startedAt = Date.now();
      const sessionId = Math.random().toString(16).slice(2, 14);
      const routing = getCurrentGenericRoutingSnapshot(context, "web_search.extra_sources");
      const { searchUpstreamMode, searchUpstreamOrder } = getSystemSettings(context.db);
      const inputJson = { query, platform, model, extra_sources };

      let outcome: UpstreamSearchOutcome;
      try {
        outcome = await runUpstreamSearch(context, {
          query,
          platform,
          model,
          sessionId,
          mode: searchUpstreamMode,
          order: searchUpstreamOrder,
        });
      } catch (error) {
        const message =
          error instanceof UpstreamSearchError
            ? error.message
            : `Unexpected upstream search error: ${
                error instanceof Error ? error.message : "Unknown error"
              }`;
        saveSearchSession(context.db, sessionId, message, []);
        logSearchRequest(context, routing, {
          toolName: "web_search",
          status: "failed",
          finalProvider: null,
          searchUpstreamMode,
          searchUpstreamOrder,
          attemptLogs: error instanceof UpstreamSearchError ? error.attemptLogs : [],
          startedAt,
          errorSummary: message,
          inputJson,
          messages: null,
          metadata: {
            ...(searchUpstreamOrder ? { searchUpstreamOrder } : { searchUpstreamMode }),
            upstreams: resolveUpstreamOrder(searchUpstreamMode, searchUpstreamOrder),
            usage: error instanceof UpstreamSearchError ? error.recordedUsage : undefined,
          },
        });
        return toolJsonResult({
          session_id: sessionId,
          content: message,
          sources_count: 0,
        });
      }

      if (outcome.invalidModel) {
        const content = `Invalid model: ${outcome.invalidModel}`;
        saveSearchSession(context.db, sessionId, content, []);
        logSearchRequest(context, routing, {
          toolName: "web_search",
          status: "failed",
          finalProvider: null,
          searchUpstreamMode,
          searchUpstreamOrder,
          attemptLogs: outcome.attemptLogs,
          startedAt,
          errorSummary: content,
          inputJson,
          messages: null,
          metadata: {
            ...(searchUpstreamOrder ? { searchUpstreamOrder } : { searchUpstreamMode }),
            upstream: outcome.upstream,
            invalidModel: outcome.invalidModel,
          },
        });
        return toolJsonResult({
          session_id: sessionId,
          content,
          sources_count: 0,
        });
      }

      const mainSearchAttempts = outcome.attemptLogs.length;
      const extraSources = await getExtraSources(
        context,
        routing,
        query,
        extra_sources,
        outcome.sources,
        outcome.attemptLogs,
        outcome.recordedUsage,
      );
      const mergedSources = mergeSources(outcome.sources, extraSources);
      saveSearchSession(context.db, sessionId, outcome.answer, mergedSources);
      logSearchRequest(context, routing, {
        toolName: "web_search",
        status: "success",
        searchUpstreamMode,
        searchUpstreamOrder,
        attemptLogs: outcome.attemptLogs,
        startedAt,
        finalProvider: upstreamProvider(outcome.upstream),
        finalKeyFingerprint: outcome.keyFingerprint,
        inputJson,
        resultPreview: outcome.answer.slice(0, 280),
        messages: outcome.messages,
        metadata: {
          ...(searchUpstreamOrder ? { searchUpstreamOrder } : { searchUpstreamMode }),
          upstream: outcome.upstream,
          takeover: outcome.takeover,
          primaryUpstreamError: outcome.primaryUpstreamError,
          usedLocalAssembly: outcome.usedLocalAssembly,
          searchEngineApiFormat: outcome.searchEngineApiFormat ?? undefined,
          tavilyRequestId: outcome.tavilyRequestId ?? undefined,
          usageCredits: outcome.usageCredits ?? undefined,
          sourcesCount: mergedSources.length,
          mainSearchAttempts,
          extraSourcesRequested: extra_sources,
          extraSourcesCollected: extraSources.length,
          ...(outcome.recordedUsage.length ? { usage: outcome.recordedUsage } : {}),
        },
      });
      const artifact = saveArtifact(context, {
        toolName: "web_search",
        kind: "text",
        title: query,
        summary: {
          session_id: sessionId,
          query,
          sources_count: mergedSources.length,
        },
        content: outcome.answer,
        totalItems: null,
      });
      const budget = readResultBudget(context);
      const page = getResultPage(context, {
        resultId: artifact.id,
        maxChars: budget.firstResponseChars,
      });
      const preview = page?.text ?? "";
      return toolJsonResult({
        session_id: sessionId,
        content: preview,
        content_truncated: page?.truncated ?? false,
        returned_chars: preview.length,
        total_chars: artifact.totalChars,
        result_id: artifact.id,
        result_uri: artifact.uri,
        next_cursor: page?.next_cursor ?? null,
        sources_count: mergedSources.length,
      });
    },
  );

  registeredTools.set("web_search", webSearchTool);

  const getSourcesTool = server.registerTool(
    "get_sources",
    {
      description: "Retrieve a bounded page of cached sources for a previous web_search call. Use get_result_page for remaining pages.",
      inputSchema: z.object({
        session_id: z.string(),
      }),
    },
    async ({ session_id }) => {
      const session = getSearchSession(context.db, session_id);
      if (!session) {
        return toolErrorResult("session_id_not_found_or_expired", { session_id });
      }
      const artifact = saveArtifact(context, {
        toolName: "get_sources",
        kind: "sources",
        title: `Sources for search session ${session_id}`,
        summary: {
          session_id,
          sources_count: session.sourcesCount,
        },
        content: session.sources,
        totalItems: session.sourcesCount,
      });
      const budget = readResultBudget(context);
      const page = getResultPage(context, {
        resultId: artifact.id,
        maxItems: 20,
        maxChars: budget.firstResponseChars,
      });
      return toolJsonResult({
        session_id,
        sources: page?.items ?? [],
        sources_count: session.sourcesCount,
        returned_items: page?.returned_items ?? 0,
        result_id: artifact.id,
        result_uri: artifact.uri,
        next_cursor: page?.next_cursor ?? null,
        truncated: page?.truncated ?? false,
        total_chars: artifact.totalChars,
      });
    },
  );
  registeredTools.set("get_sources", getSourcesTool);

  {
    const tool = server.registerTool(
      "web_fetch",
      {
        description: "Fetch one known page and return extracted Markdown content. This tool follows generic routing and is not intended for structured extraction or deep crawling.",
        inputSchema: z.object({
          url: z.string().url(),
        }),
      },
      async ({ url }) => {
        const fetched = await buildWebFetchResult(context, url);
        if (!fetched.ok) {
          return toolErrorResult(`Extraction failed: ${fetched.error}`, { url });
        }
        const { content, upstreamTruncated, upstreamTotalChars } = fetched;
        const artifact = saveArtifact(context, {
          toolName: "web_fetch",
          kind: "text",
          title: url,
          summary: {
            url,
            content_chars: content.length,
            ...(upstreamTruncated ? { upstream_truncated: true, upstream_total_chars: upstreamTotalChars } : {}),
          },
          content,
          totalItems: null,
        });
        const budget = readResultBudget(context);
        const page = getResultPage(context, {
          resultId: artifact.id,
          maxChars: budget.firstResponseChars,
        });
        const preview = page?.text ?? "";
        return toolJsonResult({
          url,
          content_preview: preview,
          returned_chars: preview.length,
          total_chars: artifact.totalChars,
          result_id: artifact.id,
          result_uri: artifact.uri,
          next_cursor: page?.next_cursor ?? null,
          truncated: upstreamTruncated || (page?.truncated ?? false),
        });
      },
    );
    registeredTools.set("web_fetch", tool);
    trackTool(
      registeredTools,
      conditionalTools,
      tool,
      "web_fetch",
    );
  }

  {
    const tool = server.registerTool(
      "web_map",
      {
        description: "Discover URLs on one website and return its structure. This tool follows generic routing and does not return full page content.",
        inputSchema: z.object({
          url: z.string().url(),
          instructions: z.string().optional().default(""),
          max_depth: z.number().int().min(1).max(5).optional().default(1),
          max_breadth: z.number().int().min(1).max(500).optional().default(20),
          limit: z.number().int().min(1).max(500).optional().default(50),
          timeout: z.number().int().min(10).max(150).optional().default(150),
        }),
      },
      async ({
        url,
        instructions = "",
        max_depth = 1,
        max_breadth = 20,
        limit = 50,
        timeout = 150,
      }) => {
        const mapped = await buildWebMapResult(context, {
          url,
          instructions,
          maxDepth: max_depth,
          maxBreadth: max_breadth,
          limit,
          timeout,
        });
        if (!mapped.ok) {
          return toolErrorResult(`Mapping failed: ${mapped.error}`, { url, limit });
        }
        const content = mapped.content;
        const artifact = saveArtifact(context, {
          toolName: "web_map",
          kind: "text",
          title: url,
          summary: {
            url,
            limit,
            content_chars: content.length,
          },
          content,
          totalItems: null,
        });
        const budget = readResultBudget(context);
        const page = getResultPage(context, {
          resultId: artifact.id,
          maxChars: budget.firstResponseChars,
        });
        const preview = page?.text ?? "";
        return toolJsonResult({
          url,
          map_preview: preview,
          returned_chars: preview.length,
          total_chars: artifact.totalChars,
          result_id: artifact.id,
          result_uri: artifact.uri,
          next_cursor: page?.next_cursor ?? null,
          truncated: page?.truncated ?? false,
        });
      },
    );
    registeredTools.set("web_map", tool);
    trackTool(
      registeredTools,
      conditionalTools,
      tool,
      "web_map",
    );
  }

  const providerTools = registerProviderTools(server, context);
  for (const [toolName, tool] of providerTools.entries()) {
    registeredTools.set(toolName, tool);
    conditionalTools.set(toolName, tool);
  }

  // Initial tool surface sync
  const toolSurface = getToolSurfaceSnapshot(context);
  const exposedTools = new Set(toolSurface.exposedTools);
  for (const [toolName, tool] of conditionalTools.entries()) {
    if (exposedTools.has(toolName)) {
      tool.enable();
    } else {
      tool.disable();
    }
  }

  const getConfigInfoTool = server.registerTool(
    "get_config_info",
    {
      description: "Returns current server configuration and tests search engine connectivity.",
      inputSchema: z.object({}),
    },
    async () => {
      const liveToolSurface = getToolSurfaceSnapshot(context);
      const providerConfigs = REMOTE_PROVIDERS.map((provider) =>
        getProviderConfig(context.db, provider),
      );
      const settings = getSystemSettings(context.db);
      let connectionTest: Record<string, unknown>;

      try {
        const models = await listSearchEngineModels(requireSearchEngineConfig(context));
        connectionTest = {
          status: "Connected",
          message: `Retrieved ${models.length} models successfully`,
          available_models: models,
        };
      } catch (error) {
        connectionTest = {
          status: "Connection failed",
          message: error instanceof Error ? error.message : "Unknown error",
        };
      }

      return budgetedToolJsonResult(context, "get_config_info", {
        settings,
        generic_routing: liveToolSurface.genericRouting,
        provider_capabilities: liveToolSurface.providerCapabilities,
        tool_surface: {
          generic_tools: liveToolSurface.genericTools,
          provider_tools: liveToolSurface.providerTools,
          meta_tools: liveToolSurface.metaTools,
          planning_tools: liveToolSurface.planningTools,
          exposed_tools: liveToolSurface.exposedTools,
          hidden_tools: liveToolSurface.hiddenTools,
          requires_reconnect: liveToolSurface.requiresReconnect,
          behavior_changes_apply_immediately: liveToolSurface.behaviorChangesApplyImmediately,
          last_refreshed_at: liveToolSurface.lastRefreshedAt,
        },
        tool_surface_notes: liveToolSurface.clientGuidance.systemBehavior,
        providers: providerConfigs,
        key_pool_status: providerConfigs
          .filter((item) => item?.provider !== SEARCH_ENGINE_PROVIDER)
          .map((item) => ({
            provider: item?.provider,
            enabled: item?.enabled,
            key_count: item?.keyCount ?? 0,
          })),
        connection_test: connectionTest,
      });
    },
  );

  const switchModelTool = server.registerTool(
    "switch_model",
    {
      description: "Switches the default search model used for web_search operations.",
      inputSchema: z.object({
        model: z.string(),
      }),
    },
    async ({ model }) => {
      const previous = getSystemSettings(context.db).defaultSearchModel;
      saveSystemSetting(context.db, "default_search_model", model);
      return budgetedToolJsonResult(context, "switch_model", {
        status: "Success",
        previous_model: previous,
        current_model: model,
        message: `Model switched from ${previous} to ${model}`,
      });
    },
  );

  const planIntentTool = server.registerTool(
    "plan_intent",
    {
      description:
        "PLANNING STEP 1 (REQUIRED before any search/fetch tool). Analyze user intent, domain, query type, time sensitivity, and ambiguities. Must be the FIRST tool called for any research question.",
      inputSchema: z.object({
        thought: z.string(),
        core_question: z.string(),
        query_type: z.string(),
        time_sensitivity: z.string(),
        session_id: z.string().optional().default(""),
        confidence: z.number().min(0).max(1).optional().default(1),
        domain: z.string().optional().default(""),
        premise_valid: z.boolean().optional(),
        ambiguities: z.string().optional().default(""),
        unverified_terms: z.string().optional().default(""),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({ thought, session_id, confidence, is_revision, ...rest }) =>
      budgetedToolJsonResult(
        context,
        "plan_intent",
        processPlanningPhase(context, "intent_analysis", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: {
            ...rest,
            ambiguities: rest.ambiguities
              ? rest.ambiguities.split(",").map((item) => item.trim()).filter(Boolean)
              : undefined,
            unverified_terms: rest.unverified_terms
              ? rest.unverified_terms.split(",").map((item) => item.trim()).filter(Boolean)
              : undefined,
          },
        }),
      ),
  );

  const planComplexityTool = server.registerTool(
    "plan_complexity",
    {
        description:
          "PLANNING STEP 2 (REQUIRED after plan_intent). Assess search complexity level 1-3, estimate sub-queries and tool calls. Determines how many sub-queries to decompose.",
      inputSchema: z.object({
        session_id: z.string(),
        thought: z.string(),
        level: z.number().int().min(1).max(3),
        estimated_sub_queries: z.number().int().min(1),
        estimated_tool_calls: z.number().int().min(1),
        justification: z.string(),
        confidence: z.number().min(0).max(1).optional().default(1),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({ session_id, thought, confidence, is_revision, ...rest }) =>
      budgetedToolJsonResult(
        context,
        "plan_complexity",
        processPlanningPhase(context, "complexity_assessment", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: rest,
        }),
      ),
  );

  const planSubQueryTool = server.registerTool(
    "plan_sub_query",
    {
        description:
          "PLANNING STEP 3 (call once per sub-query, after plan_complexity). Decompose the research into independent, self-contained sub-queries with clear boundaries.",
      inputSchema: z.object({
        session_id: z.string(),
        thought: z.string(),
        id: z.string(),
        goal: z.string(),
        expected_output: z.string(),
        boundary: z.string(),
        confidence: z.number().min(0).max(1).optional().default(1),
        depends_on: z.string().optional().default(""),
        tool_hint: z.string().optional().default(""),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({ session_id, thought, confidence, is_revision, depends_on, ...rest }) =>
      budgetedToolJsonResult(
        context,
        "plan_sub_query",
        processPlanningPhase(context, "query_decomposition", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: {
            ...rest,
            depends_on: depends_on
              ? depends_on.split(",").map((item) => item.trim()).filter(Boolean)
              : undefined,
          },
        }),
      ),
  );

  const planSearchTermTool = server.registerTool(
    "plan_search_term",
    {
        description:
          "PLANNING STEP 4 (one call per term, after plan_sub_query). Define a specific search keyword/phrase for a sub-query. Multiple short queries beat one long dump.",
      inputSchema: z.object({
        session_id: z.string(),
        thought: z.string(),
        term: z.string(),
        purpose: z.string(),
        round: z.number().int().min(1),
        confidence: z.number().min(0).max(1).optional().default(1),
        approach: z.string().optional().default(""),
        fallback_plan: z.string().optional().default(""),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({
      session_id,
      thought,
      confidence,
      approach,
      fallback_plan,
      is_revision,
      term,
      purpose,
      round,
    }) =>
      budgetedToolJsonResult(
        context,
        "plan_search_term",
        processPlanningPhase(context, "search_strategy", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: {
            approach: approach || undefined,
            fallback_plan: fallback_plan || undefined,
            search_terms: [{ term, purpose, round }],
          },
        }),
      ),
  );

  const planToolMappingTool = server.registerTool(
    "plan_tool_mapping",
    {
        description:
          "PLANNING STEP 5 (after plan_search_term). Map each sub-query to the best tool: web_search (general), tavily_crawl (deep site), web_fetch (known URL), firecrawl_* (structured extraction).",
      inputSchema: z.object({
        session_id: z.string(),
        thought: z.string(),
        sub_query_id: z.string(),
        tool: z.string(),
        reason: z.string(),
        confidence: z.number().min(0).max(1).optional().default(1),
        params_json: z.string().optional().default(""),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({
      session_id,
      thought,
      confidence,
      params_json,
      is_revision,
      ...rest
    }) =>
      budgetedToolJsonResult(
        context,
        "plan_tool_mapping",
        processPlanningPhase(context, "tool_selection", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: {
            ...rest,
            params: params_json ? JSON.parse(params_json) : undefined,
          },
        }),
      ),
  );

  const planExecutionTool = server.registerTool(
    "plan_execution",
    {
        description:
          "PLANNING STEP 6 (final step before execution). Define parallel groups and sequential dependencies. After this, execute searches according to the plan.",
      inputSchema: z.object({
        session_id: z.string(),
        thought: z.string(),
        parallel_groups: z.string(),
        sequential: z.string(),
        estimated_rounds: z.number().int().min(1),
        confidence: z.number().min(0).max(1).optional().default(1),
        is_revision: z.boolean().optional().default(false),
      }),
    },
    async ({
      session_id,
      thought,
      confidence,
      parallel_groups,
      sequential,
      estimated_rounds,
      is_revision,
    }) =>
      budgetedToolJsonResult(
        context,
        "plan_execution",
        processPlanningPhase(context, "execution_order", {
          sessionId: session_id,
          thought,
          confidence,
          isRevision: is_revision,
          data: {
            parallel: parallel_groups
              ? parallel_groups
                  .split(";")
                  .map((group) => group.split(",").map((item) => item.trim()).filter(Boolean))
              : [],
            sequential: sequential
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean),
            estimated_rounds,
          },
        }),
      ),
  );

  for (const [toolName, tool] of [
    ["get_config_info", getConfigInfoTool],
    ["switch_model", switchModelTool],
    ["plan_intent", planIntentTool],
    ["plan_complexity", planComplexityTool],
    ["plan_sub_query", planSubQueryTool],
    ["plan_search_term", planSearchTermTool],
    ["plan_tool_mapping", planToolMappingTool],
    ["plan_execution", planExecutionTool],
  ] as const) {
    registeredTools.set(toolName, tool);
    conditionalTools.set(toolName, tool);
  }

  return {
    server,
    registeredTools,
    conditionalTools,
    syncToolSurface(nextToolSurface) {
      const exposedTools = new Set(nextToolSurface.exposedTools);
      for (const [toolName, tool] of conditionalTools.entries()) {
        if (exposedTools.has(toolName)) {
          tool.enable();
        } else {
          tool.disable();
        }
      }
    },
  };
}

export function createMcpServer(context: AppContext): McpServer {
  return createMcpRuntime(context).server;
}

export { isInitializeRequest };
