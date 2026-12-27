import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BootstrapConfig } from "../bootstrap.js";
import {
  isRuntimeSecretGenerated,
  setRuntimeSecret,
} from "../lib/runtime-secrets.js";
import { getEffectiveMcpBearerToken } from "../repos/settings-repo.js";
import { SCHEMA_SQL } from "./schema.js";

export interface AppDatabase {
  sqlite: DatabaseSync;
  now(): string;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  return rows.some((row) => row.name === column);
}

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  alterSql: string,
): void {
  if (!columnExists(db, table, column)) {
    db.exec(alterSql);
  }
}

function ensureDataDirectory(databasePath: string): void {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
}

function hasEncryptedProviderData(db: DatabaseSync): boolean {
  const configRow = db.prepare(
    "SELECT EXISTS(SELECT 1 FROM provider_configs WHERE api_key_encrypted <> '') AS present",
  ).get() as { present: number };
  if (configRow.present === 1) {
    return true;
  }
  const keyRow = db.prepare(
    "SELECT EXISTS(SELECT 1 FROM provider_keys LIMIT 1) AS present",
  ).get() as { present: number };
  return keyRow.present === 1;
}

function assertEncryptionKeyCompatibility(
  db: DatabaseSync,
  config: BootstrapConfig,
): void {
  if (!isRuntimeSecretGenerated(config.runtimeSecrets, "encryptionKey")) {
    return;
  }
  if (!hasEncryptedProviderData(db)) {
    return;
  }
  throw new Error(
    "APP_ENCRYPTION_KEY is missing, but encrypted provider secrets already exist. Restore runtime-secrets.json or set APP_ENCRYPTION_KEY explicitly.",
  );
}

export function applyMigrations(db: DatabaseSync): void {
  ensureColumn(
    db,
    "provider_configs",
    "api_format",
    "ALTER TABLE provider_configs ADD COLUMN api_format TEXT NOT NULL DEFAULT 'openai_chat_completions'",
  );
  db.prepare(
    "UPDATE provider_configs SET api_format = 'openai_chat_completions' WHERE provider = 'search_engine' AND (api_format IS NULL OR api_format = '')",
  ).run();
  ensureColumn(
    db,
    "admin_users",
    "password_updated_at",
    "ALTER TABLE admin_users ADD COLUMN password_updated_at TEXT",
  );
  ensureColumn(
    db,
    "request_logs",
    "input_json",
    "ALTER TABLE request_logs ADD COLUMN input_json TEXT",
  );
  ensureColumn(
    db,
    "request_logs",
    "result_preview",
    "ALTER TABLE request_logs ADD COLUMN result_preview TEXT",
  );
  ensureColumn(
    db,
    "request_logs",
    "messages_json",
    "ALTER TABLE request_logs ADD COLUMN messages_json TEXT",
  );
  ensureColumn(
    db,
    "request_logs",
    "provider_order_json",
    "ALTER TABLE request_logs ADD COLUMN provider_order_json TEXT NOT NULL DEFAULT '[]'",
  );
  ensureColumn(
    db,
    "request_logs",
    "metadata_json",
    "ALTER TABLE request_logs ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'",
  );
  ensureColumn(
    db,
    "request_attempt_logs",
    "error_type",
    "ALTER TABLE request_attempt_logs ADD COLUMN error_type TEXT",
  );
  ensureColumn(
    db,
    "request_attempt_logs",
    "provider_base_url",
    "ALTER TABLE request_attempt_logs ADD COLUMN provider_base_url TEXT",
  );
  ensureColumn(
    db,
    "provider_keys",
    "note",
    "ALTER TABLE provider_keys ADD COLUMN note TEXT NOT NULL DEFAULT ''",
  );
  ensureColumn(
    db,
    "provider_keys",
    "last_check_status",
    "ALTER TABLE provider_keys ADD COLUMN last_check_status TEXT NOT NULL DEFAULT 'unknown'",
  );
  ensureColumn(
    db,
    "provider_keys",
    "last_checked_at",
    "ALTER TABLE provider_keys ADD COLUMN last_checked_at TEXT",
  );
  ensureColumn(
    db,
    "provider_keys",
    "last_check_error",
    "ALTER TABLE provider_keys ADD COLUMN last_check_error TEXT",
  );
  ensureColumn(
    db,
    "provider_keys",
    "quota_json",
    "ALTER TABLE provider_keys ADD COLUMN quota_json TEXT NOT NULL DEFAULT '{}'",
  );
  ensureColumn(
    db,
    "provider_keys",
    "quota_synced_at",
    "ALTER TABLE provider_keys ADD COLUMN quota_synced_at TEXT",
  );
  ensureColumn(
    db,
    "provider_keys",
    "cooldown_until",
    "ALTER TABLE provider_keys ADD COLUMN cooldown_until TEXT",
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS tool_result_artifacts (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      uri TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL DEFAULT 'application/json',
      title TEXT,
      summary_json TEXT NOT NULL DEFAULT '{}',
      content_json TEXT NOT NULL,
      total_items INTEGER,
      total_chars INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`,
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_tool_result_artifacts_created_at ON tool_result_artifacts(created_at)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_tool_result_artifacts_tool_name_created_at ON tool_result_artifacts(tool_name, created_at DESC)",
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS backup_runs (
      id TEXT PRIMARY KEY,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      object_key TEXT,
      size_bytes INTEGER,
      duration_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      pruned_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL
    )`,
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_backup_runs_created_at ON backup_runs(created_at DESC)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_backup_runs_trigger_created_at ON backup_runs(trigger, created_at DESC)",
  );
}

export function refreshRequestLogSearchIndex(db: DatabaseSync): void {
  db.exec("DELETE FROM request_logs_fts");
  db.exec(
    `INSERT INTO request_logs_fts(
       request_id,
       tool_name,
       target_url,
       final_provider,
       error_summary,
       result_preview
     )
     SELECT
       id,
       COALESCE(tool_name, ''),
       COALESCE(target_url, ''),
       COALESCE(final_provider, ''),
       COALESCE(error_summary, ''),
       COALESCE(result_preview, '')
     FROM request_logs`,
  );
}

function seedSystemSettings(
  db: DatabaseSync,
  now: string,
  mcpBearerToken: string,
): void {
  const defaults = [
    ["generic_routing_mode", JSON.stringify("ordered_failover")],
    ["generic_provider_order", JSON.stringify(["tavily", "firecrawl", "keenable"])],
    ["default_search_model", JSON.stringify("grok-4-fast")],
    ["log_retention_days", JSON.stringify(7)],
    ["allowed_origins", JSON.stringify([])],
    ["mcp_result_budget", JSON.stringify({
      firstResponseChars: 20_000,
      pageChars: 50_000,
      hardResponseChars: 200_000,
    })],
    ["mcp_bearer_token", JSON.stringify(mcpBearerToken)],
  ];
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
  );
  for (const [key, value] of defaults) {
    stmt.run(key, value, now);
  }
}

function seedProviderConfigs(db: DatabaseSync, now: string): void {
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO provider_configs (provider, enabled, base_url, api_key_encrypted, api_format, timeout_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  stmt.run("search_engine", 0, "", "", "openai_chat_completions", 30000, now);
  stmt.run("tavily", 0, "https://api.tavily.com", "", "openai_chat_completions", 30000, now);
  stmt.run("keenable", 0, "https://api.keenable.ai", "", "openai_chat_completions", 30000, now);
  stmt.run("firecrawl", 0, "https://api.firecrawl.dev/v2", "", "openai_chat_completions", 30000, now);
}

function initializeSqlite(
  sqlite: DatabaseSync,
  config: BootstrapConfig,
  options?: { skipGeneratedKeyCheck?: boolean },
): void {
  sqlite.exec(SCHEMA_SQL);
  applyMigrations(sqlite);
  refreshRequestLogSearchIndex(sqlite);
  if (!options?.skipGeneratedKeyCheck) {
    assertEncryptionKeyCompatibility(sqlite, config);
  }
  const now = new Date().toISOString();
  seedSystemSettings(sqlite, now, config.mcpBearerToken);
  seedProviderConfigs(sqlite, now);
}

function syncEffectiveMcpBearerToken(
  db: AppDatabase,
  config: BootstrapConfig,
): void {
  const effectiveMcpBearerToken = getEffectiveMcpBearerToken(db, config.mcpBearerToken);
  if (effectiveMcpBearerToken !== config.mcpBearerToken) {
    config.mcpBearerToken = effectiveMcpBearerToken;
    setRuntimeSecret(config.runtimeSecrets, "mcpBearerToken", effectiveMcpBearerToken);
  }
}

export function createDatabase(config: BootstrapConfig): AppDatabase {
  ensureDataDirectory(config.databasePath);
  const sqlite = new DatabaseSync(config.databasePath);
  initializeSqlite(sqlite, config);
  const db: AppDatabase = {
    sqlite,
    now: () => new Date().toISOString(),
  };
  syncEffectiveMcpBearerToken(db, config);
  return db;
}

export function reopenDatabase(
  db: AppDatabase,
  config: BootstrapConfig,
): void {
  ensureDataDirectory(config.databasePath);
  const sqlite = new DatabaseSync(config.databasePath);
  initializeSqlite(sqlite, config, { skipGeneratedKeyCheck: true });
  db.sqlite = sqlite;
  syncEffectiveMcpBearerToken(db, config);
}
