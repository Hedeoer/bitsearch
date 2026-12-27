import { nanoid } from "nanoid";
import type { GenericRoutingSnapshot, KeyPoolProvider } from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import {
  insertAttemptLogs,
  insertRequestLog,
} from "../repos/log-repo.js";
import {
  getCandidateKeys,
  getProviderConfig,
  markKeyUsage,
} from "../repos/provider-repo.js";
import { HttpRequestError } from "../lib/http.js";
import { KeenablePageError } from "./keenable-client.js";

const KEENABLE_COOLDOWN_MS = 60_000;

export function keyCooldownMs(provider: KeyPoolProvider, retryable: boolean): number {
  return provider === "keenable" && retryable ? KEENABLE_COOLDOWN_MS : 0;
}

type FetchExecutor<TInput, TResult> = (
  provider: KeyPoolProvider,
  secret: string,
  input: TInput,
  timeoutMs: number,
) => Promise<TResult>;

interface RouterResult<TResult> {
  ok: boolean;
  data?: TResult;
  error?: string;
}

function previewResult(result: unknown): string | null {
  if (typeof result === "string") {
    return result.slice(0, 280);
  }
  try {
    return JSON.stringify(result).slice(0, 280);
  } catch {
    return null;
  }
}

export function classifyErrorType(error: unknown, provider?: KeyPoolProvider): string {
  if (error instanceof HttpRequestError) {
    if (provider === "keenable") {
      if (error.statusCode === 402) return "quota_exhausted";
      if (error.statusCode === 401) return "authentication_error";
    }
    if (error.statusCode === 429) {
      return "rate_limit";
    }
    if (error.statusCode === 432 || error.statusCode === 433) {
      return "rate_limit";
    }
    if (error.statusCode === 408) {
      return "timeout";
    }
    if (error.statusCode !== null && error.statusCode >= 500) {
      return "upstream_5xx";
    }
    return "http_error";
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "timeout";
  }
  return "network_error";
}

export function isFailoverError(error: unknown, provider?: KeyPoolProvider): { retryable: boolean; statusCode: number | null; message: string } {
  if (error instanceof HttpRequestError) {
    if (provider === "keenable") {
      const status = error.statusCode;
      const retryable = status === 401 || status === 402 || status === 408 || status === 429 ||
        (status !== null && status >= 500 && (!(error instanceof KeenablePageError) || error.retryable !== false));
      return { retryable, statusCode: status, message: error.message };
    }
    const retryable =
      error.statusCode === 429 ||
      error.statusCode === 408 ||
      error.statusCode === 401 ||
      error.statusCode === 432 ||
      error.statusCode === 433 ||
      (error.statusCode !== null && error.statusCode >= 500);
    return {
      retryable,
      statusCode: error.statusCode,
      message: error.message,
    };
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { retryable: true, statusCode: null, message: error.message };
  }
  if (error instanceof Error) {
    return { retryable: true, statusCode: null, message: error.message };
  }
  return { retryable: true, statusCode: null, message: "Unknown provider error" };
}

export async function runWithKeyPool<TInput, TResult>(
  context: AppContext,
  routing: GenericRoutingSnapshot,
  toolName: string,
  targetUrl: string,
  input: TInput,
  executor: FetchExecutor<TInput, TResult>,
  logResult?: (result: TResult) => { preview: string; metadata: Record<string, unknown> },
): Promise<RouterResult<TResult>> {
  const requestId = nanoid();
  const startedAt = Date.now();
  const attemptLogs: Array<{
    requestLogId: string;
    provider: KeyPoolProvider;
    keyFingerprint: string | null;
    attemptNo: number;
    status: "success" | "failed";
    statusCode: number | null;
    durationMs: number;
    errorSummary: string | null;
    errorType: string | null;
    providerBaseUrl: string | null;
  }> = [];

  const providers = routing.effectiveProviderOrder;
  let attemptNo = 0;

  for (const provider of providers) {
    const providerConfig = getProviderConfig(context.db, provider);
    if (!providerConfig?.enabled) {
      continue;
    }

    const keys = getCandidateKeys(context.db, provider, context.bootstrap.encryptionKey);
    for (const key of keys) {
      attemptNo += 1;
      const attemptStarted = Date.now();
      try {
        const result = await executor(provider, key.secret, input, providerConfig.timeoutMs);
        markKeyUsage(context.db, key.id, 200, null);
        attemptLogs.push({
          requestLogId: requestId,
          provider,
          keyFingerprint: key.fingerprint,
          attemptNo,
          status: "success",
          statusCode: 200,
          durationMs: Date.now() - attemptStarted,
          errorSummary: null,
          errorType: null,
          providerBaseUrl: providerConfig.baseUrl,
        });
        const details = logResult?.(result);
        insertRequestLog(context.db, {
          id: requestId,
          toolName,
          targetUrl,
          strategy: routing.mode,
          finalProvider: provider,
          finalKeyFingerprint: key.fingerprint,
          attempts: attemptNo,
          status: "success",
          durationMs: Date.now() - startedAt,
          errorSummary: null,
          inputJson: input as Record<string, unknown>,
          resultPreview: previewResult(details?.preview ?? result),
          messages: null,
          providerOrder: routing.effectiveProviderOrder,
          metadata: {
            genericRoutingMode: routing.mode,
            requestedProviderOrder: routing.requestedProviderOrder,
            effectiveProviderOrder: routing.effectiveProviderOrder,
            ...details?.metadata,
          },
        });
        insertAttemptLogs(context.db, attemptLogs);
        return { ok: true, data: result };
      } catch (error) {
        const info = isFailoverError(error, provider);
        markKeyUsage(context.db, key.id, info.statusCode, info.message, keyCooldownMs(provider, info.retryable));
        attemptLogs.push({
          requestLogId: requestId,
          provider,
          keyFingerprint: key.fingerprint,
          attemptNo,
          status: "failed",
          statusCode: info.statusCode,
          durationMs: Date.now() - attemptStarted,
          errorSummary: info.message,
          errorType: classifyErrorType(error, provider),
          providerBaseUrl: providerConfig.baseUrl,
        });
        if (!info.retryable) {
          break;
        }
      }
    }
  }

  const errorSummary =
    attemptLogs.at(-1)?.errorSummary ??
    "No enabled provider or usable key is available for the current strategy";
  insertRequestLog(context.db, {
    id: requestId,
    toolName,
    targetUrl,
    strategy: routing.mode,
    finalProvider: null,
    finalKeyFingerprint: null,
    attempts: attemptNo,
    status: "failed",
    durationMs: Date.now() - startedAt,
    errorSummary,
    inputJson: input as Record<string, unknown>,
    resultPreview: null,
    messages: null,
    providerOrder: routing.effectiveProviderOrder,
    metadata: {
      genericRoutingMode: routing.mode,
      requestedProviderOrder: routing.requestedProviderOrder,
      effectiveProviderOrder: routing.effectiveProviderOrder,
    },
  });
  insertAttemptLogs(context.db, attemptLogs);
  return { ok: false, error: errorSummary };
}
