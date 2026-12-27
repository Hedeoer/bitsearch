import { Router } from "express";
import { SEARCH_ENGINE_PROVIDER, type ProviderConfigRecord } from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import { getEffectiveAllowPrivateHttp } from "../bootstrap.js";
import { HttpRequestError } from "../lib/http.js";
import { broadcastToolListChanged } from "../mcp/transport-router.js";
import { getDashboardSummary } from "../repos/dashboard-repo.js";
import { getBackupAlertSummary } from "../repos/backup-repo.js";
import {
  listRequestAttempts,
  listRequestLogs,
} from "../repos/log-repo.js";
import {
  deleteKeys,
  getProviderApiKey,
  importKeys,
  listProviderConfigs,
  listProviderKeys,
  saveProviderConfig,
  setKeysEnabled,
} from "../repos/provider-repo.js";
import {
  getKeyPoolSummary,
  getKeySecret,
  listManagedKeys,
  updateKeyNote,
} from "../repos/key-pool-repo.js";
import {
  getEffectiveMcpBearerToken,
  getSystemSettings,
  saveMcpBearerToken,
  saveSystemSettings,
} from "../repos/settings-repo.js";
import {
  getAdminAccessInfo,
  getAdminAuthKey,
  saveAdminAuthKey,
} from "../services/admin-access-service.js";
import { syncKeyQuotas, testKeys } from "../services/key-pool-service.js";
import { getMcpAccessInfo } from "../services/mcp-access-service.js";
import { listAvailableSearchEngineModels } from "../services/search-engine-service.js";
import { runSearchEngineRequestTest } from "../services/search-engine-service.js";
import {
  getToolSurfaceSnapshot,
  hasToolSurfaceChanged,
} from "../services/tool-surface-service.js";
import { registerActivityRoutes } from "./activity-routes.js";
import { registerBackupRoutes } from "./backup-routes.js";
import {
  csvEscape,
  parseAdminAccessPayload,
  parseCsvKeys,
  parseDisabledToolsPayload,
  parseIds,
  parseKeyLines,
  parseMcpAccessPayload,
  parseKeyPoolProvider,
  parseKeyStatus,
  parseLimit,
  parseOptionalKeyPoolProvider,
  parseProviderConfigPayload,
  parseRemoteProvider,
  parseRequiredId,
  parseSearchEngineProbePayload,
  parseSearchEngineRequestTestPayload,
  parseSystemSettingsPayload,
  parseSearchUpstreamSettingsPayload,
  parseTags,
} from "./admin-route-utils.js";

export function createAdminRouter(context: AppContext): Router {
  const router = Router();
  const allowHttpLocal = getEffectiveAllowPrivateHttp(context.bootstrap);
  const API_KEY_PREVIEW_MASK = "********";
  const API_KEY_PREVIEW_SUFFIX_LENGTH = 4;

  function createApiKeyPreview(apiKey: string): string {
    return `${API_KEY_PREVIEW_MASK}${apiKey.slice(-API_KEY_PREVIEW_SUFFIX_LENGTH)}`;
  }

  function serializeProviderConfig(config: ProviderConfigRecord): ProviderConfigRecord {
    if (!config.hasApiKey || config.provider !== SEARCH_ENGINE_PROVIDER) {
      return {
        ...config,
        apiKeyPreview: null,
      };
    }
    const apiKey = getProviderApiKey(context.db, config.provider, context.bootstrap.encryptionKey);
    return {
      ...config,
      apiKeyPreview: apiKey ? createApiKeyPreview(apiKey) : null,
    };
  }

  function listProviderConfigsResponse(): ProviderConfigRecord[] {
    return listProviderConfigs(context.db).map(serializeProviderConfig);
  }

  function runWithToolSurfaceBroadcast<T>(mutation: () => T): T {
    const before = getToolSurfaceSnapshot(context);
    const result = mutation();
    const after = getToolSurfaceSnapshot(context);
    if (hasToolSurfaceChanged(before, after)) {
      broadcastToolListChanged(context);
    }
    return result;
  }

  router.get("/dashboard", (_req, res) => {
    res.json({
      ...getDashboardSummary(context.db),
      backupAlert: getBackupAlertSummary(context.db, context.bootstrap),
    });
  });

  router.get("/system", (_req, res) => {
    res.json(getSystemSettings(context.db));
  });

  router.put("/system", (req, res) => {
    const settings = parseSystemSettingsPayload(req.body ?? {}, allowHttpLocal);
    runWithToolSurfaceBroadcast(() => saveSystemSettings(context.db, settings));
    res.json(getSystemSettings(context.db));
  });

  router.put("/search-upstream", (req, res) => {
    const payload = parseSearchUpstreamSettingsPayload(req.body ?? {});
    saveSystemSettings(context.db, payload);
    const settings = getSystemSettings(context.db);
    res.json("searchUpstreamOrder" in payload
      ? { searchUpstreamOrder: settings.searchUpstreamOrder }
      : { searchUpstreamMode: settings.searchUpstreamMode });
  });

  router.get("/tool-surface", (_req, res) => {
    res.json(getToolSurfaceSnapshot(context));
  });

  router.put("/tools/disabled", (req, res) => {
    const payload = parseDisabledToolsPayload(req.body ?? {});
    runWithToolSurfaceBroadcast(() => {
      saveSystemSettings(context.db, payload);
    });
    res.json(getToolSurfaceSnapshot(context));
  });

  router.get("/mcp-access", (req, res) => {
    res.json(getMcpAccessInfo(context, req));
  });

  router.put("/mcp-access", (req, res) => {
    const payload = parseMcpAccessPayload(req.body ?? {});
    saveMcpBearerToken(context.db, payload.bearerToken);
    res.json(getMcpAccessInfo(context, req));
  });

  router.post("/mcp-access/reveal", (_req, res) => {
    res.json({
      secret: getEffectiveMcpBearerToken(
        context.db,
        context.bootstrap.mcpBearerToken,
      ),
    });
  });

  router.get("/admin-access", (_req, res) => {
    res.json(getAdminAccessInfo(context));
  });

  router.put("/admin-access", (req, res) => {
    const payload = parseAdminAccessPayload(req.body ?? {});
    saveAdminAuthKey(context, payload.authKey);
    res.json(getAdminAccessInfo(context));
  });

  router.post("/admin-access/reveal", (_req, res) => {
    res.json({
      secret: getAdminAuthKey(context),
    });
  });

  router.get("/providers", (_req, res) => {
    res.json(listProviderConfigsResponse());
  });

  router.put("/providers/:provider", (req, res) => {
    const provider = parseRemoteProvider(req.params.provider);
    const payload = parseProviderConfigPayload(req.body ?? {}, allowHttpLocal, provider);
    runWithToolSurfaceBroadcast(() => {
      saveProviderConfig(context.db, provider, {
        ...payload,
        encryptionKey: context.bootstrap.encryptionKey,
      });
    });
    res.json(listProviderConfigsResponse());
  });

  router.post("/providers/:provider/reveal-key", (req, res) => {
    const provider = parseRemoteProvider(req.params.provider);
    if (provider !== SEARCH_ENGINE_PROVIDER) {
      res.status(400).json({ error: "reveal_not_supported" });
      return;
    }
    const apiKey = getProviderApiKey(context.db, provider, context.bootstrap.encryptionKey);
    res.json({ apiKey: apiKey ?? "" });
  });

  router.post("/providers/:provider/models", (req, res) => {
    const provider = parseRemoteProvider(req.params.provider);
    if (provider !== SEARCH_ENGINE_PROVIDER) {
      res.status(400).json({ error: "provider_model_listing_not_supported" });
      return;
    }
    const payload = parseSearchEngineProbePayload(req.body ?? {}, allowHttpLocal);
    listAvailableSearchEngineModels(context, {
      baseUrl: payload.baseUrl,
      timeoutMs: payload.timeoutMs,
      apiFormat: payload.apiFormat,
      ...(payload.useSavedApiKey ? {} : { apiKey: payload.apiKey }),
    })
      .then((models) => {
        res.json({
          provider,
          apiFormat: payload.apiFormat,
          probeMode: "models_endpoint",
          models,
        });
      })
      .catch((error) => {
        if (error instanceof HttpRequestError) {
          res.status(502).json({ message: error.message || "search_engine_models_fetch_failed" });
          return;
        }
        res.status(400).json({
          message: error instanceof Error ? error.message : "search_engine_models_unavailable",
        });
      });
  });

  router.post("/providers/:provider/request-test", (req, res, next) => {
    const provider = parseRemoteProvider(req.params.provider);
    if (provider !== SEARCH_ENGINE_PROVIDER) {
      res.status(400).json({ error: "provider_request_test_not_supported" });
      return;
    }
    const payload = parseSearchEngineRequestTestPayload(req.body ?? {}, allowHttpLocal);
    runSearchEngineRequestTest(context, payload)
      .then((result) => {
        res.json(result);
      })
      .catch(next);
  });

  router.get("/keys", (req, res) => {
    const provider = parseKeyPoolProvider(req.query.provider);
    res.json(
      listManagedKeys(
        context.db,
        {
          provider,
          status: parseKeyStatus(req.query.status),
          query: String(req.query.query ?? ""),
          tag: String(req.query.tag ?? ""),
        },
        context.bootstrap.encryptionKey,
      ),
    );
  });

  router.get("/keys/summary", (req, res) => {
    const provider = parseKeyPoolProvider(req.query.provider);
    res.json(getKeyPoolSummary(context.db, provider, context.bootstrap.encryptionKey));
  });

  router.post("/keys/import-text", (req, res) => {
    const provider = parseKeyPoolProvider(req.body?.provider);
    const raw = String(req.body?.rawKeys ?? "");
    const tags = parseTags(req.body?.tags);
    res.json(
      runWithToolSurfaceBroadcast(() =>
        importKeys(context.db, provider, parseKeyLines(raw), tags, context.bootstrap.encryptionKey),
      ),
    );
  });

  router.post("/keys/import-csv", (req, res) => {
    const provider = parseKeyPoolProvider(req.body?.provider);
    const csv = String(req.body?.csv ?? "");
    const tags = parseTags(req.body?.tags);
    res.json(
      runWithToolSurfaceBroadcast(() =>
        importKeys(context.db, provider, parseCsvKeys(csv), tags, context.bootstrap.encryptionKey),
      ),
    );
  });

  router.patch("/keys/meta", (req, res) => {
    const id = parseRequiredId(req.body?.id, "invalid_key_id");
    updateKeyNote(context.db, id, String(req.body?.note ?? ""));
    res.json({ ok: true });
  });

  router.patch("/keys/bulk", (req, res) => {
    const ids = parseIds(req.body?.ids);
    const enabled = Boolean(req.body?.enabled);
    const changed = runWithToolSurfaceBroadcast(() =>
      setKeysEnabled(context.db, ids, enabled),
    );
    res.json({ changed });
  });

  router.post("/keys/test", (req, res, next) => {
    const provider = parseKeyPoolProvider(req.body?.provider);
    testKeys(context, provider, parseIds(req.body?.ids))
      .then((result) => res.json(result))
      .catch(next);
  });

  router.post("/keys/quota-sync", (req, res, next) => {
    const provider = parseKeyPoolProvider(req.body?.provider);
    syncKeyQuotas(context, provider, parseIds(req.body?.ids))
      .then((result) => res.json(result))
      .catch(next);
  });

  router.post("/keys/reveal", (req, res) => {
    const id = parseRequiredId(req.body?.id, "invalid_key_id");
    const secret = getKeySecret(context.db, id, context.bootstrap.encryptionKey);
    if (!secret) {
      res.status(404).json({ error: "key_not_found" });
      return;
    }
    res.json({ secret });
  });

  router.delete("/keys", (req, res) => {
    const ids = parseIds(req.body?.ids);
    const changed = runWithToolSurfaceBroadcast(() =>
      deleteKeys(context.db, ids),
    );
    res.json({ changed });
  });

  router.get("/keys/export.csv", (req, res) => {
    const provider = parseOptionalKeyPoolProvider(req.query.provider);
    const rows = listProviderKeys(context.db, provider);
    const csv = [
      [
        "fingerprint",
        "name",
        "provider",
        "enabled",
        "tags",
        "last_used_at",
        "last_error",
        "last_status_code",
      ].map(csvEscape).join(","),
      ...rows.map((row) =>
        [
          row.fingerprint,
          row.name,
          row.provider,
          row.enabled ? "true" : "false",
          row.tags.join("|"),
          row.lastUsedAt ?? "",
          row.lastError ?? "",
          row.lastStatusCode ?? "",
        ].map(csvEscape).join(","),
      ),
    ].join("\n");
    res.type("text/csv").send(csv);
  });

  router.get("/logs", (req, res) => {
    res.json(listRequestLogs(context.db, parseLimit(req.query.limit, 100, 500)));
  });
  registerActivityRoutes(router, context);
  registerBackupRoutes(router, context);

  router.get("/logs/attempts", (req, res) => {
    res.json(listRequestAttempts(context.db, parseLimit(req.query.limit, 200, 1000)));
  });

  return router;
}
