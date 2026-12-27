import type { AppDatabase } from "../db/database.js";
import type { KeyPoolProvider, SystemSettings } from "../../shared/contracts.js";
import { KNOWN_MCP_TOOLS, SEARCH_UPSTREAM_MODES, SEARCH_UPSTREAM_PROVIDERS, type SearchUpstreamProvider } from "../../shared/tool-surface.js";
import {
  createDefaultSystemSettings,
  mapLegacyRoutingSettings,
  normalizeGenericProviderOrder,
} from "../lib/generic-routing.js";

const DEFAULT_SEARCH_MODEL_KEY = "default_search_model";
const GENERIC_PROVIDER_ORDER_KEY = "generic_provider_order";
const GENERIC_ROUTING_MODE_KEY = "generic_routing_mode";
const SEARCH_UPSTREAM_ORDER_KEY = "search_upstream_order";
const SEARCH_UPSTREAM_MODE_KEY = "search_upstream_mode";
const MCP_BEARER_TOKEN_KEY = "mcp_bearer_token";
const DISABLED_TOOLS_KEY = "disabled_tools";

const KNOWN_TOOL_SET = new Set<string>(KNOWN_MCP_TOOLS);

interface SettingRow {
  key: string;
  value: string;
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function getStoredSetting<T>(
  db: AppDatabase,
  key: string,
): T | null {
  const row = db.sqlite
    .prepare("SELECT value FROM system_settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  if (!row) {
    return null;
  }
  return parseJson<T>(row.value);
}

function parseSearchUpstreamMode(
  value: SystemSettings["searchUpstreamMode"] | null,
): SystemSettings["searchUpstreamMode"] {
  if (value && (SEARCH_UPSTREAM_MODES as readonly string[]).includes(value)) {
    return value;
  }
  return createDefaultSystemSettings().searchUpstreamMode;
}

export function getSystemSettings(db: AppDatabase): SystemSettings {
  const rows = db.sqlite
    .prepare("SELECT key, value FROM system_settings")
    .all() as unknown as SettingRow[];

  const map = new Map(rows.map((row) => [row.key, row.value]));
  const defaults = createDefaultSystemSettings();
  const genericRoutingMode = getStoredSetting<SystemSettings["genericRoutingMode"]>(
    db,
    GENERIC_ROUTING_MODE_KEY,
  );
  const genericProviderOrder = getStoredSetting<KeyPoolProvider[]>(
    db,
    GENERIC_PROVIDER_ORDER_KEY,
  );
  const routingSettings =
    genericRoutingMode && genericProviderOrder
      ? {
          genericRoutingMode,
          genericProviderOrder: normalizeGenericProviderOrder(
            genericRoutingMode,
            genericProviderOrder,
          ),
        }
      : mapLegacyRoutingSettings(
          getStoredSetting<"strict_firecrawl" | "strict_tavily" | "auto_ordered">(
            db,
            "fetch_mode",
          ),
          getStoredSetting<KeyPoolProvider[]>(db, "provider_priority"),
        );

  const storedOrder = getStoredSetting<unknown>(db, SEARCH_UPSTREAM_ORDER_KEY);
  const searchUpstreamOrder = Array.isArray(storedOrder) && storedOrder.length > 0 &&
    storedOrder.every((provider) => SEARCH_UPSTREAM_PROVIDERS.includes(provider)) &&
    new Set(storedOrder).size === storedOrder.length
    ? storedOrder as SearchUpstreamProvider[]
    : null;

  return {
    ...routingSettings,
    ...(searchUpstreamOrder ? { searchUpstreamOrder } : {}),
    searchUpstreamMode: parseSearchUpstreamMode(
      getStoredSetting<SystemSettings["searchUpstreamMode"]>(
        db,
        SEARCH_UPSTREAM_MODE_KEY,
      ),
    ),
    defaultSearchModel: parseJson<string>(
      map.get(DEFAULT_SEARCH_MODEL_KEY) ?? JSON.stringify(defaults.defaultSearchModel),
    ),
    logRetentionDays: parseJson<number>(
      map.get("log_retention_days") ?? JSON.stringify(defaults.logRetentionDays),
    ),
    allowedOrigins: parseJson<string[]>(
      map.get("allowed_origins") ?? JSON.stringify(defaults.allowedOrigins),
    ),
    disabledTools: parseDisabledTools(
      map.get(DISABLED_TOOLS_KEY) ?? JSON.stringify(defaults.disabledTools),
    ),
    mcpResultBudget: parseJson<SystemSettings["mcpResultBudget"]>(
      map.get("mcp_result_budget") ?? JSON.stringify(defaults.mcpResultBudget),
    ),
  };
}

function parseDisabledTools(value: string): string[] {
  const parsed = parseJson<unknown>(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return [...new Set(
    parsed.filter((item): item is string => typeof item === "string" && KNOWN_TOOL_SET.has(item)),
  )];
}

export function saveSystemSetting(db: AppDatabase, key: string, value: unknown): void {
  db.sqlite
    .prepare(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), db.now());
}

export function saveSystemSettings(db: AppDatabase, settings: Partial<SystemSettings>): void {
  if (settings.genericRoutingMode) {
    saveSystemSetting(db, GENERIC_ROUTING_MODE_KEY, settings.genericRoutingMode);
  }
  if (settings.genericProviderOrder) {
    const mode = settings.genericRoutingMode ?? getSystemSettings(db).genericRoutingMode;
    saveSystemSetting(
      db,
      GENERIC_PROVIDER_ORDER_KEY,
      normalizeGenericProviderOrder(mode, settings.genericProviderOrder),
    );
  }
  if (settings.searchUpstreamMode) {
    saveSystemSetting(db, SEARCH_UPSTREAM_MODE_KEY, settings.searchUpstreamMode);
    if (!settings.searchUpstreamOrder) saveSystemSetting(db, SEARCH_UPSTREAM_ORDER_KEY, null);
  }
  if (settings.searchUpstreamOrder) {
    saveSystemSetting(db, SEARCH_UPSTREAM_ORDER_KEY, settings.searchUpstreamOrder);
  }
  if (settings.defaultSearchModel) {
    saveSystemSetting(db, DEFAULT_SEARCH_MODEL_KEY, settings.defaultSearchModel);
  }
  if (typeof settings.logRetentionDays === "number") {
    saveSystemSetting(db, "log_retention_days", settings.logRetentionDays);
  }
  if (settings.allowedOrigins) {
    saveSystemSetting(db, "allowed_origins", settings.allowedOrigins);
  }
  if (settings.disabledTools) {
    saveSystemSetting(
      db,
      DISABLED_TOOLS_KEY,
      settings.disabledTools.filter((tool) => KNOWN_TOOL_SET.has(tool)),
    );
  }
  if (settings.mcpResultBudget) {
    saveSystemSetting(db, "mcp_result_budget", settings.mcpResultBudget);
  }
}

export function getEffectiveMcpBearerToken(
  db: AppDatabase,
  fallbackToken: string,
): string {
  const storedToken = getStoredSetting<string>(db, MCP_BEARER_TOKEN_KEY)?.trim();
  return storedToken || fallbackToken;
}

export function saveMcpBearerToken(
  db: AppDatabase,
  token: string,
): void {
  saveSystemSetting(db, MCP_BEARER_TOKEN_KEY, token);
}
