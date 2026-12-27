import type {
  FirecrawlHistoricalQuotaSnapshot,
  FirecrawlTeamQuotaSnapshot,
  KeyPoolProvider,
  ProviderKeyQuotaSnapshot,
  TavilyAccountQuotaSnapshot,
  TavilyKeyQuotaSnapshot,
} from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import {
  firecrawlCreditUsage,
  firecrawlHistoricalCreditUsage,
} from "../providers/firecrawl-client.js";
import { tavilyUsage } from "../providers/tavily-client.js";
import {
  listActionableKeys,
  saveKeyHealth,
  saveKeyQuota,
} from "../repos/key-pool-repo.js";
import { getProviderConfig, markKeyUsage } from "../repos/provider-repo.js";
import { keenableBilling, keenableSearch } from "../providers/keenable-client.js";
import { classifyErrorType, isFailoverError, keyCooldownMs } from "../providers/fetch-router.js";
import { insertAttemptLogs, insertRequestLog } from "../repos/log-repo.js";
import { nanoid } from "nanoid";

interface BatchActionResult {
  updated: number;
  failed: number;
}

function requireProviderConfig(context: AppContext, provider: KeyPoolProvider) {
  const config = getProviderConfig(context.db, provider);
  if (!config) {
    throw new Error(`provider_config_not_found:${provider}`);
  }
  return config;
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function mapTavilyKeyQuota(payload: Awaited<ReturnType<typeof tavilyUsage>>): TavilyKeyQuotaSnapshot {
  return {
    usage: toNumber(payload.key?.usage),
    limit: toNumber(payload.key?.limit),
    searchUsage: toNumber(payload.key?.search_usage),
    extractUsage: toNumber(payload.key?.extract_usage),
    crawlUsage: toNumber(payload.key?.crawl_usage),
    mapUsage: toNumber(payload.key?.map_usage),
    researchUsage: toNumber(payload.key?.research_usage),
  };
}

function mapTavilyAccountQuota(
  payload: Awaited<ReturnType<typeof tavilyUsage>>,
): TavilyAccountQuotaSnapshot | null {
  if (!payload.account) {
    return null;
  }
  return {
    currentPlan: payload.account.current_plan ?? null,
    planUsage: toNumber(payload.account.plan_usage),
    planLimit: toNumber(payload.account.plan_limit),
    paygoUsage: toNumber(payload.account.paygo_usage),
    paygoLimit: toNumber(payload.account.paygo_limit),
    searchUsage: toNumber(payload.account.search_usage),
    extractUsage: toNumber(payload.account.extract_usage),
    crawlUsage: toNumber(payload.account.crawl_usage),
    mapUsage: toNumber(payload.account.map_usage),
    researchUsage: toNumber(payload.account.research_usage),
  };
}

function mapFirecrawlTeamQuota(
  payload: Awaited<ReturnType<typeof firecrawlCreditUsage>>,
): FirecrawlTeamQuotaSnapshot {
  return {
    remainingCredits: toNumber(payload.data?.remainingCredits),
    planCredits: toNumber(payload.data?.planCredits),
    billingPeriodStart: payload.data?.billingPeriodStart ?? null,
    billingPeriodEnd: payload.data?.billingPeriodEnd ?? null,
  };
}

function pickHistoricalQuota(
  payload: Awaited<ReturnType<typeof firecrawlHistoricalCreditUsage>>,
): FirecrawlHistoricalQuotaSnapshot {
  const periods = (payload.periods ?? [])
    .sort((left, right) => (left.startDate ?? "").localeCompare(right.startDate ?? ""));
  const latest = periods.at(-1);
  if (!latest) {
    return {
      totalCredits: null,
      startDate: null,
      endDate: null,
    };
  }
  return {
    totalCredits: toNumber(latest.creditsUsed ?? latest.totalCredits),
    startDate: latest.startDate ?? null,
    endDate: latest.endDate ?? null,
  };
}

function mergeQuota(
  current: ProviderKeyQuotaSnapshot | null,
  next: ProviderKeyQuotaSnapshot,
): ProviderKeyQuotaSnapshot {
  return {
    ...(current ?? {}),
    ...next,
  };
}

async function refreshTavilyKeys(
  context: AppContext,
  ids: string[],
): Promise<BatchActionResult> {
  const config = requireProviderConfig(context, "tavily");
  const keys = listActionableKeys(context.db, "tavily", ids, context.bootstrap.encryptionKey);
  let updated = 0;
  let failed = 0;

  for (const key of keys) {
    try {
      const usage = await tavilyUsage({
        apiKey: key.secret,
        baseUrl: config.baseUrl,
        timeoutMs: config.timeoutMs,
      });
      saveKeyHealth(context.db, key.id, "healthy", null);
      saveKeyQuota(context.db, key.id, {
        tavily: {
          key: mapTavilyKeyQuota(usage),
          account: mapTavilyAccountQuota(usage),
        },
      });
      updated += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "quota_sync_failed";
      saveKeyHealth(context.db, key.id, "unhealthy", message);
      failed += 1;
    }
  }

  return { updated, failed };
}

async function refreshFirecrawlKeys(
  context: AppContext,
  ids: string[],
  includeHistorical: boolean,
): Promise<BatchActionResult> {
  const config = requireProviderConfig(context, "firecrawl");
  const keys = listActionableKeys(context.db, "firecrawl", ids, context.bootstrap.encryptionKey);
  let updated = 0;
  let failed = 0;

  for (const key of keys) {
    try {
      const teamUsage = await firecrawlCreditUsage({
        apiKey: key.secret,
        baseUrl: config.baseUrl,
        timeoutMs: config.timeoutMs,
      });
      const historical = includeHistorical
        ? await firecrawlHistoricalCreditUsage({
            apiKey: key.secret,
            baseUrl: config.baseUrl,
            timeoutMs: config.timeoutMs,
          })
        : null;
      saveKeyHealth(context.db, key.id, "healthy", null);
      saveKeyQuota(
        context.db,
        key.id,
        mergeQuota(key.quota, {
          firecrawl: {
            team: mapFirecrawlTeamQuota(teamUsage),
            historical: historical ? pickHistoricalQuota(historical) : key.quota?.firecrawl?.historical ?? null,
          },
        }),
      );
      updated += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "quota_sync_failed";
      saveKeyHealth(context.db, key.id, "unhealthy", message);
      failed += 1;
    }
  }

  return { updated, failed };
}

async function refreshKeenableKeys(context: AppContext, ids: string[], test: boolean): Promise<BatchActionResult> {
  const config = requireProviderConfig(context, "keenable");
  const result = { updated: 0, failed: 0 };
  // The provider switch controls automatic routing. Operators can check keys before enabling it.
  const keys = listActionableKeys(context.db, "keenable", ids, context.bootstrap.encryptionKey);
  for (const key of keys) {
    const client = { apiKey: key.secret, baseUrl: config.baseUrl, timeoutMs: config.timeoutMs };
    if (!test) {
      try {
        const balance = await keenableBilling(client);
        saveKeyQuota(context.db, key.id, { keenable: { balance } });
        result.updated++;
      } catch {
        saveKeyQuota(context.db, key.id, { keenable: { balance: null } }, false);
        result.failed++;
      }
      continue;
    }

    const startedAt = Date.now();
    const requestId = nanoid();
    const query = "Keenable API documentation";
    let status: "success" | "failed" = "success";
    let statusCode: number | null = 200;
    let errorType: string | null = null;
    let errorSummary: string | null = null;
    let usage = null;
    try {
      usage = (await keenableSearch(client, query, 1)).usage;
      saveKeyHealth(context.db, key.id, "healthy", null);
      markKeyUsage(context.db, key.id, 200, null);
      result.updated++;
    } catch (error) {
      const failure = isFailoverError(error, "keenable");
      status = "failed";
      statusCode = failure.statusCode;
      errorType = classifyErrorType(error, "keenable");
      errorSummary = errorType + ": " + failure.message;
      saveKeyHealth(context.db, key.id, "unhealthy", errorSummary);
      markKeyUsage(context.db, key.id, statusCode, errorSummary, keyCooldownMs("keenable", failure.retryable));
      result.failed++;
    }
    const durationMs = Date.now() - startedAt;
    insertRequestLog(context.db, {
      id: requestId,
      toolName: "key_test",
      targetUrl: null,
      strategy: "single_provider",
      finalProvider: "keenable",
      finalKeyFingerprint: key.fingerprint,
      attempts: 1,
      status,
      durationMs,
      errorSummary,
      inputJson: { query },
      resultPreview: null,
      messages: null,
      providerOrder: ["keenable"],
      metadata: { usage },
    });
    insertAttemptLogs(context.db, [{
      requestLogId: requestId,
      provider: "keenable",
      providerBaseUrl: config.baseUrl,
      keyFingerprint: key.fingerprint,
      attemptNo: 1,
      status,
      statusCode,
      durationMs,
      errorSummary,
      errorType,
    }]);
  }
  return result;
}

export async function testKeys(
  context: AppContext,
  provider: KeyPoolProvider,
  ids: string[],
): Promise<BatchActionResult> {
  if (provider === "keenable") return refreshKeenableKeys(context, ids, true);
  return provider === "tavily"
    ? refreshTavilyKeys(context, ids)
    : refreshFirecrawlKeys(context, ids, false);
}

export async function syncKeyQuotas(
  context: AppContext,
  provider: KeyPoolProvider,
  ids: string[],
): Promise<BatchActionResult> {
  if (provider === "keenable") return refreshKeenableKeys(context, ids, false);
  return provider === "tavily"
    ? refreshTavilyKeys(context, ids)
    : refreshFirecrawlKeys(context, ids, true);
}
