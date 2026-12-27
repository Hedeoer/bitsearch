import { KEY_POOL_PROVIDERS, type KeyPoolProvider } from "../../shared/contracts.js";
import type { GenericRoutingMode, SystemSettings } from "../../shared/tool-surface.js";

const DEFAULT_PROVIDER_ORDER: KeyPoolProvider[] = [...KEY_POOL_PROVIDERS];

export const GENERIC_TOOL_CAPABILITIES = {
  web_fetch: KEY_POOL_PROVIDERS,
  web_map: ["tavily", "firecrawl"],
  "web_search.extra_sources": KEY_POOL_PROVIDERS,
} as const satisfies Record<string, readonly KeyPoolProvider[]>;

export type GenericRoutedTool = keyof typeof GENERIC_TOOL_CAPABILITIES;

type LegacyFetchMode = "strict_firecrawl" | "strict_tavily" | "auto_ordered";

function dedupeProviders(order: KeyPoolProvider[]): KeyPoolProvider[] {
  return order.filter((provider, index) => order.indexOf(provider) === index);
}

export function normalizeGenericProviderOrder(
  mode: GenericRoutingMode,
  order: KeyPoolProvider[],
): KeyPoolProvider[] {
  const unique = dedupeProviders(order).filter((provider) =>
    DEFAULT_PROVIDER_ORDER.includes(provider),
  );
  if (mode === "single_provider") {
    return [unique[0] ?? DEFAULT_PROVIDER_ORDER[0]];
  }
  if (unique.length === DEFAULT_PROVIDER_ORDER.length) {
    return unique;
  }
  const fallback = DEFAULT_PROVIDER_ORDER.filter((provider) => !unique.includes(provider));
  return [...unique, ...fallback].slice(0, DEFAULT_PROVIDER_ORDER.length);
}

export function createDefaultSystemSettings(): SystemSettings {
  return {
    genericRoutingMode: "ordered_failover",
    genericProviderOrder: [...DEFAULT_PROVIDER_ORDER],
    searchUpstreamMode: "llm_first",
    defaultSearchModel: "grok-4-fast",
    logRetentionDays: 7,
    allowedOrigins: [],
    disabledTools: [],
    mcpResultBudget: {
      firstResponseChars: 20_000,
      pageChars: 50_000,
      hardResponseChars: 200_000,
    },
  };
}

export function mapLegacyRoutingSettings(
  fetchMode: LegacyFetchMode | null,
  providerPriority: KeyPoolProvider[] | null,
): Pick<SystemSettings, "genericRoutingMode" | "genericProviderOrder"> {
  if (fetchMode === "strict_tavily") {
    return {
      genericRoutingMode: "single_provider",
      genericProviderOrder: ["tavily"],
    };
  }
  if (fetchMode === "strict_firecrawl") {
    return {
      genericRoutingMode: "single_provider",
      genericProviderOrder: ["firecrawl"],
    };
  }
  return {
    genericRoutingMode: "ordered_failover",
    genericProviderOrder: normalizeGenericProviderOrder(
      "ordered_failover",
      providerPriority ?? DEFAULT_PROVIDER_ORDER,
    ),
  };
}

export function resolveEffectiveGenericProviderOrder(
  settings: Pick<SystemSettings, "genericRoutingMode" | "genericProviderOrder">,
  availableProviders: KeyPoolProvider[],
): KeyPoolProvider[] {
  const requested = normalizeGenericProviderOrder(
    settings.genericRoutingMode,
    settings.genericProviderOrder,
  );
  return requested.filter((provider) => availableProviders.includes(provider));
}
