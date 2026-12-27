import { legacySearchProviderOrder, type SearchUpstreamMode, type SearchUpstreamProvider } from "../../shared/tool-surface.js";
import type { RequestAttemptRecord } from "../../shared/contracts.js";
import { classifyErrorType, isFailoverError, keyCooldownMs } from "../providers/fetch-router.js";
import type { AppContext } from "../app-context.js";
import { splitAnswerAndSources } from "../lib/source-utils.js";
import {
  getCandidateKeys,
  getProviderConfig,
  markKeyUsage,
} from "../repos/provider-repo.js";
import {
  buildSearchMessages,
  listSearchEngineModels,
  searchWithSearchEngine,
} from "../providers/search-engine-client.js";
import { keenableSearch, type KeenableUsage } from "../providers/keenable-client.js";
import { tavilyUpstreamSearch } from "../providers/tavily-client.js";
import { requireSearchEngineConfig } from "./search-engine-service.js";

// Locked Tavily upstream decisions (research report, 2026-10):
// - search_depth "advanced" (2 credits/request)
// - include_answer "advanced" (Tavily-side LLM answer; no extra credit cost documented)
// - max_results 5 (official agents recommendation)
// - chunks_per_source 3 (official default/recommendation)
// - auto_parameters / exact_match / safe_search / raw_content / language / country off
// - dedicated 60s timeout for the search call (official SDK default)
const TAVILY_UPSTREAM_SEARCH_DEPTH = "advanced" as const;
const TAVILY_UPSTREAM_INCLUDE_ANSWER = "advanced" as const;
const TAVILY_UPSTREAM_MAX_RESULTS = 5;
const TAVILY_UPSTREAM_CHUNKS_PER_SOURCE = 3;
const TAVILY_UPSTREAM_TIMEOUT_MS = 60_000;

class EmptySearchResultError extends Error {}

export type SearchUpstream = "llm" | "tavily" | "keenable";
export type SearchUsage = { attemptNo: number; provider: "tavily" | "firecrawl" | "keenable"; usage: KeenableUsage | Record<string, unknown> };

export function upstreamProvider(upstream: SearchUpstream): SearchUpstreamProvider {
  return upstream === "llm" ? "search_engine" : upstream;
}

export type SearchAttemptLog = Omit<RequestAttemptRecord, "id" | "requestLogId" | "createdAt">;

function searchErrorDetails(error: unknown): Pick<SearchAttemptLog, "statusCode" | "errorType" | "errorSummary"> {
  const errorSummary = error instanceof Error ? error.message : "Unknown upstream error";
  if (error instanceof EmptySearchResultError) {
    return { statusCode: 200, errorType: "empty_result", errorSummary };
  }
  const code = error && typeof error === "object" && "statusCode" in error ? error.statusCode : null;
  const statusCode = typeof code === "number" ? code : null;
  const errorType = error instanceof DOMException && error.name === "TimeoutError" || statusCode === 408
    ? "timeout"
    : statusCode === 429 || statusCode === 432 || statusCode === 433
      ? "rate_limit"
      : statusCode !== null && statusCode >= 500
        ? "upstream_5xx"
        : statusCode !== null
          ? "http_error"
          : "network_error";
  return { statusCode, errorType, errorSummary };
}

function recordAttempt(
  logs: SearchAttemptLog[],
  startedAt: number,
  detail: Omit<SearchAttemptLog, "attemptNo" | "durationMs">,
): void {
  logs.push({ ...detail, attemptNo: logs.length + 1, durationMs: Date.now() - startedAt });
}

export interface UpstreamSearchOutcome {
  upstream: SearchUpstream;
  attemptLogs: SearchAttemptLog[];
  recordedUsage: SearchUsage[];
  answer: string;
  sources: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: string }> | null;
  invalidModel: string | null;
  searchEngineApiFormat: string | null;
  keyFingerprint: string | null;
  tavilyRequestId: string | null;
  usageCredits: number | null;
  usedLocalAssembly: boolean;
  takeover: boolean;
  primaryUpstreamError: string | null;
}

export class UpstreamSearchError extends Error {
  readonly attempts: Array<{ upstream: SearchUpstream; error: string }>;
  readonly attemptLogs: SearchAttemptLog[];
  readonly recordedUsage: SearchUsage[];

  constructor(attempts: Array<{ upstream: SearchUpstream; error: string }>, attemptLogs: SearchAttemptLog[] = [], recordedUsage: SearchUsage[] = []) {
    super(
      `Upstream search failed: ${attempts
        .map((attempt) => `${attempt.upstream}: ${attempt.error}`)
        .join("; ")}`,
    );
    this.name = "UpstreamSearchError";
    this.attempts = attempts;
    this.attemptLogs = [...attemptLogs];
    this.recordedUsage = [...recordedUsage];
  }
}

interface UpstreamAttemptOutcome {
  answer: string;
  sources: Array<Record<string, unknown>>;
  messages: Array<{ role: string; content: string }> | null;
  invalidModel: string | null;
  searchEngineApiFormat: string | null;
  keyFingerprint: string | null;
  tavilyRequestId: string | null;
  usageCredits: number | null;
  usedLocalAssembly: boolean;
}

export function resolveUpstreamOrder(mode: SearchUpstreamMode, order?: SearchUpstreamProvider[]): SearchUpstream[] {
  return (order ?? legacySearchProviderOrder(mode)).map((provider) => provider === "search_engine" ? "llm" : provider);
}

export async function runUpstreamSearch(
  context: AppContext,
  input: {
    query: string;
    platform: string;
    model: string;
    sessionId: string;
    mode: SearchUpstreamMode;
    order?: SearchUpstreamProvider[];
  },
): Promise<UpstreamSearchOutcome> {
  const order = resolveUpstreamOrder(input.mode, input.order);
  const attempts: Array<{ upstream: SearchUpstream; error: string }> = [];
  const attemptLogs: SearchAttemptLog[] = [];
  const recordedUsage: SearchUsage[] = [];
  let primaryUpstreamError: string | null = null;

  for (const [index, upstream] of order.entries()) {
    const startedAt = Date.now();
    const priorAttempts = attemptLogs.length;
    const provider = upstreamProvider(upstream);
    const providerBaseUrl = getProviderConfig(context.db, provider)?.baseUrl ?? null;
    try {
      const attempt =
        upstream === "llm"
          ? await runLlmUpstream(context, input)
          : upstream === "tavily"
            ? await runTavilyUpstream(context, input, attemptLogs)
            : await runKeenableUpstream(context, input.query, attemptLogs, recordedUsage);

      if (upstream === "llm") {
        recordAttempt(attemptLogs, startedAt, {
          provider,
          providerBaseUrl,
          keyFingerprint: null,
          status: attempt.invalidModel ? "failed" : "success",
          statusCode: attempt.invalidModel ? null : 200,
          errorType: attempt.invalidModel ? "invalid_model" : null,
          errorSummary: attempt.invalidModel ? `Invalid model: ${attempt.invalidModel}` : null,
        });
      }
      if (attempt.invalidModel) {
        // Caller error: surface the invalid model without silently
        // switching upstreams.
        return {
          upstream,
          attemptLogs,
          recordedUsage,
          answer: "",
          sources: [],
          messages: null,
          invalidModel: attempt.invalidModel,
          searchEngineApiFormat: attempt.searchEngineApiFormat,
          keyFingerprint: null,
          tavilyRequestId: null,
          usageCredits: null,
          usedLocalAssembly: false,
          takeover: false,
          primaryUpstreamError,
        };
      }

      return {
        upstream,
        attemptLogs,
        recordedUsage,
        ...attempt,
        takeover: index > 0,
        primaryUpstreamError,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown upstream error";
      attempts.push({ upstream, error: message });
      // Per-key failures are already recorded by Tavily. Record one upstream
      // attempt for LLM failures or preflight failures (disabled/no keys/config).
      if (attemptLogs.length === priorAttempts) {
        recordAttempt(attemptLogs, startedAt, {
          provider,
          providerBaseUrl,
          keyFingerprint: null,
          status: "failed",
          ...searchErrorDetails(error),
          ...(upstream !== "llm" || message.startsWith("Configuration error:")
            ? { errorType: "configuration_error" }
            : {}),
        });
      }
      if (index === 0) {
        primaryUpstreamError = message;
      }
    }
  }

  throw new UpstreamSearchError(attempts, attemptLogs, recordedUsage);
}

async function runLlmUpstream(
  context: AppContext,
  input: { query: string; platform: string; model: string },
): Promise<UpstreamAttemptOutcome> {
  const searchEngineConfig = requireSearchEngineConfig(context, {
    model: input.model,
  });

  if (input.model) {
    const models = await listSearchEngineModels(searchEngineConfig);
    if (models.length > 0 && !models.includes(input.model)) {
      return {
        answer: "",
        sources: [],
        messages: null,
        invalidModel: input.model,
        searchEngineApiFormat: searchEngineConfig.apiFormat,
        keyFingerprint: null,
        tavilyRequestId: null,
        usageCredits: null,
        usedLocalAssembly: false,
      };
    }
  }

  const messages = buildSearchMessages(input.query, input.platform);
  const answerText = await searchWithSearchEngine(searchEngineConfig, messages);
  const { answer, sources } = splitAnswerAndSources(answerText);
  if (!answer.trim()) {
    throw new EmptySearchResultError("search_engine returned an empty answer");
  }
  return {
    answer,
    sources,
    messages,
    invalidModel: null,
    searchEngineApiFormat: searchEngineConfig.apiFormat,
    keyFingerprint: null,
    tavilyRequestId: null,
    usageCredits: null,
    usedLocalAssembly: false,
  };
}

async function runTavilyUpstream(
  context: AppContext,
  input: { query: string; sessionId: string },
  attemptLogs: SearchAttemptLog[],
): Promise<UpstreamAttemptOutcome> {
  const providerConfig = getProviderConfig(context.db, "tavily");
  if (!providerConfig?.enabled) {
    throw new Error("tavily provider is not enabled");
  }
  const keys = getCandidateKeys(
    context.db,
    "tavily",
    context.bootstrap.encryptionKey,
  );
  if (keys.length === 0) {
    throw new Error("no usable tavily key is available");
  }

  let lastError = "unknown tavily search error";
  for (const key of keys) {
    const startedAt = Date.now();
    try {
      const result = await tavilyUpstreamSearch(
        {
          apiKey: key.secret,
          baseUrl: providerConfig.baseUrl,
          timeoutMs: providerConfig.timeoutMs,
        },
        {
          query: input.query,
          maxResults: TAVILY_UPSTREAM_MAX_RESULTS,
          searchDepth: TAVILY_UPSTREAM_SEARCH_DEPTH,
          includeAnswer: TAVILY_UPSTREAM_INCLUDE_ANSWER,
          chunksPerSource: TAVILY_UPSTREAM_CHUNKS_PER_SOURCE,
          includeUsage: true,
          sessionId: input.sessionId,
          timeoutMs: TAVILY_UPSTREAM_TIMEOUT_MS,
        },
      );

      const remoteAnswer = result.answer?.trim() ?? "";
      const usedLocalAssembly = remoteAnswer.length === 0;
      const answer = usedLocalAssembly
        ? assembleSearchAnswer(input.query, result.results)
        : remoteAnswer;
      if (!answer.trim()) {
        throw new EmptySearchResultError("tavily returned neither an answer nor results");
      }

      markKeyUsage(context.db, key.id, 200, null);
      recordAttempt(attemptLogs, startedAt, {
        provider: "tavily",
        providerBaseUrl: providerConfig.baseUrl,
        keyFingerprint: key.fingerprint,
        status: "success",
        statusCode: 200,
        errorType: null,
        errorSummary: null,
      });
      return {
        answer,
        sources: result.results.map((item) => ({
          title: item.title,
          url: item.url,
          content: item.content,
          score: item.score,
          provider: "tavily",
        })),
        messages: null,
        invalidModel: null,
        searchEngineApiFormat: null,
        keyFingerprint: key.fingerprint,
        tavilyRequestId: result.requestId,
        usageCredits: result.usageCredits,
        usedLocalAssembly,
      };
    } catch (error) {
      const detail = searchErrorDetails(error);
      markKeyUsage(context.db, key.id, detail.statusCode, detail.errorSummary);
      recordAttempt(attemptLogs, startedAt, {
        provider: "tavily",
        providerBaseUrl: providerConfig.baseUrl,
        keyFingerprint: key.fingerprint,
        status: "failed",
        ...detail,
      });
      if (error instanceof EmptySearchResultError || !isFailoverError(error).retryable) {
        throw error;
      }
      lastError = detail.errorSummary ?? "Unknown tavily search error";
    }
  }

  throw new Error(`all tavily keys failed: ${lastError}`);
}

async function runKeenableUpstream(
  context: AppContext,
  query: string,
  logs: SearchAttemptLog[],
  recordedUsage: SearchUsage[],
): Promise<UpstreamAttemptOutcome> {
  const provider = "keenable";
  const config = getProviderConfig(context.db, provider);
  if (!config?.enabled) throw new Error("keenable provider is not enabled");
  const keys = getCandidateKeys(context.db, provider, context.bootstrap.encryptionKey);
  if (keys.length === 0) throw new Error("no usable keenable key is available");

  let lastError: unknown;
  for (const key of keys) {
    const startedAt = Date.now();
    const attempt = { provider, providerBaseUrl: config.baseUrl, keyFingerprint: key.fingerprint } as const;
    try {
      const { results, usage } = await keenableSearch({ apiKey: key.secret, baseUrl: config.baseUrl, timeoutMs: config.timeoutMs }, query, 10);
      if (usage) recordedUsage.push({ attemptNo: logs.length + 1, provider, usage });
      const answer = assembleSearchAnswer(query, results);
      if (!answer) throw new EmptySearchResultError("keenable returned no results");

      markKeyUsage(context.db, key.id, 200, null);
      recordAttempt(logs, startedAt, { ...attempt, status: "success", statusCode: 200, errorType: null, errorSummary: null });
      return {
        answer,
        sources: results,
        messages: null,
        invalidModel: null,
        searchEngineApiFormat: null,
        keyFingerprint: key.fingerprint,
        tavilyRequestId: null,
        usageCredits: usage?.credits ?? null,
        usedLocalAssembly: true,
      };
    } catch (error) {
      const detail = searchErrorDetails(error);
      const empty = error instanceof EmptySearchResultError;
      const retryable = !empty && isFailoverError(error, provider).retryable;
      markKeyUsage(context.db, key.id, detail.statusCode, empty ? null : detail.errorSummary, keyCooldownMs(provider, retryable));
      recordAttempt(logs, startedAt, {
        ...attempt,
        ...detail,
        status: "failed",
        errorType: empty ? detail.errorType : classifyErrorType(error, provider),
      });
      if (!retryable) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

function assembleSearchAnswer(
  query: string,
  results: Array<{ title: string; url: string; content: string }>,
): string {
  if (results.length === 0) {
    return "";
  }
  const lines = [
    `No summarized answer was available for "${query}". Top search results:`,
  ];
  results.forEach((result, index) => {
    const title = result.title?.trim() || result.url;
    lines.push(`${index + 1}. [${title}](${result.url})`);
    const content = result.content?.trim();
    if (content) {
      lines.push(`   ${content}`);
    }
  });
  return lines.join("\n");
}
