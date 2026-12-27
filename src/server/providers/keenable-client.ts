import type { KeenableBalance } from "../../shared/contracts.js";
import { HttpRequestError, requestJson } from "../lib/http.js";

interface KeenableConfig {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
}

export interface KeenableUsage {
  sku?: string;
  amount?: number;
  credits?: number;
  paid?: boolean;
  credits_remaining?: number;
}

export class KeenablePageError extends HttpRequestError {
  constructor(message: string, status: number, readonly retryable?: boolean) {
    super(message, status);
  }
}

function call<T>(config: KeenableConfig, endpoint: "search" | "fetch" | "billing", body?: unknown) {
  if (!config.apiKey.trim()) throw new HttpRequestError("Keenable requires an API key", 401);
  return requestJson<T>(config.baseUrl.replace(/\/+$/, "") + "/v1/" + endpoint, {
    headers: { "X-API-Key": config.apiKey },
    method: body === undefined ? "GET" : "POST",
    timeoutMs: config.timeoutMs,
    redirect: "error",
    body,
  });
}

export async function keenableSearch(config: KeenableConfig, query: string, maxResults: number) {
  const limit = Math.min(maxResults, 10);
  const data = await call<{
    results?: Array<{ title?: string; url?: string; snippet?: string }>;
    usage?: KeenableUsage;
  }>(config, "search", { query, mode: "pro", max_results: limit });
  return {
    results: (data.results ?? []).flatMap((item) => {
      if (typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) return [];
      return [{ title: item.title ?? "", url: item.url, content: item.snippet ?? "", provider: "keenable" as const }];
    }).slice(0, limit),
    usage: data.usage ?? null,
  };
}

export async function keenableFetch(config: KeenableConfig, url: string) {
  const data = await call<{
    results?: Array<{
      status?: string;
      content?: string;
      truncated?: boolean;
      total_chars?: number;
      usage?: KeenableUsage;
      error?: { code?: string; status?: number; retryable?: boolean };
    }>;
  }>(config, "fetch", {
    urls: [url],
    content: { max_chars: 50_000 },
    retrieval: { max_age_hours: 0 },
  });
  const page = data.results?.[0];
  if (page?.status !== "ok" || typeof page.content !== "string" || !page.content.trim()) {
    throw new KeenablePageError(
      page?.error?.code ?? "Keenable returned no page content",
      page?.error?.status ?? 422,
      page?.error?.retryable,
    );
  }
  return {
    content: page.content,
    upstreamTruncated: page.truncated === true,
    upstreamTotalChars: page.total_chars ?? null,
    usage: page.usage ?? null,
  };
}

export async function keenableBilling(config: KeenableConfig): Promise<KeenableBalance> {
  const data = await call<{ account?: { balance?: { available?: KeenableBalance } } | null }>(config, "billing");
  const balance = data.account?.balance?.available;
  if (!balance || !Number.isFinite(balance.amount) || typeof balance.currency !== "string") {
    throw new Error("Keenable organization balance is unavailable");
  }
  return { amount: balance.amount, currency: balance.currency };
}
