import { nanoid } from "nanoid";
import type {
  KeyPoolProvider,
  SearchEngineApiFormat,
  ProviderConfigRecord,
  ProviderKeyRecord,
  RemoteProvider,
} from "../../shared/contracts.js";
import {
  REMOTE_PROVIDERS,
  SEARCH_ENGINE_PROVIDER,
  SEARCH_ENGINE_API_FORMATS,
} from "../../shared/contracts.js";
import type { AppDatabase } from "../db/database.js";
import { decryptSecret, encryptSecret, fingerprintSecret } from "../lib/crypto.js";

interface ProviderConfigRow {
  provider: string;
  enabled: number;
  base_url: string;
  api_key_encrypted: string;
  api_format: string;
  timeout_ms: number;
  updated_at: string;
}

interface ProviderKeyRow {
  id: string;
  provider: KeyPoolProvider;
  name: string;
  fingerprint: string;
  enabled: number;
  encrypted_key: string;
  tags_json: string;
  note?: string;
  last_check_status?: string;
  last_checked_at?: string | null;
  last_check_error?: string | null;
  last_used_at: string | null;
  last_error: string | null;
  last_status_code: number | null;
  quota_json?: string;
  quota_synced_at?: string | null;
  created_at: string;
  updated_at: string;
}

function mapProviderConfig(row: ProviderConfigRow): ProviderConfigRecord {
  const countRow = row as ProviderConfigRow & { key_count?: number };
  const format =
    row.provider === SEARCH_ENGINE_PROVIDER &&
    SEARCH_ENGINE_API_FORMATS.includes(row.api_format as SearchEngineApiFormat)
      ? (row.api_format as SearchEngineApiFormat)
      : "openai_chat_completions";
  return {
    provider: row.provider as ProviderConfigRecord["provider"],
    enabled: Boolean(row.enabled),
    baseUrl: row.base_url,
    apiFormat: row.provider === SEARCH_ENGINE_PROVIDER ? format : null,
    hasApiKey: Boolean(row.api_key_encrypted),
    apiKeyPreview: null,
    keyCount: Number(countRow.key_count ?? 0),
    timeoutMs: row.timeout_ms,
    updatedAt: row.updated_at,
  };
}

function mapProviderKey(row: ProviderKeyRow): ProviderKeyRecord {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    fingerprint: row.fingerprint,
    maskedValue: row.fingerprint,
    enabled: Boolean(row.enabled),
    tags: JSON.parse(row.tags_json) as string[],
    note: row.note ?? "",
    healthStatus:
      row.last_check_status === "healthy" || row.last_check_status === "unhealthy"
        ? row.last_check_status
        : "unknown",
    lastCheckedAt: row.last_checked_at ?? null,
    lastCheckError: row.last_check_error ?? null,
    lastUsedAt: row.last_used_at,
    lastError: row.last_error,
    lastStatusCode: row.last_status_code,
    requestCount: 0,
    failureCount: 0,
    quota:
      typeof row.quota_json === "string" && row.quota_json.length > 0
        ? (JSON.parse(row.quota_json) as ProviderKeyRecord["quota"])
        : null,
    quotaSyncedAt: row.quota_synced_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listProviderConfigs(db: AppDatabase): ProviderConfigRecord[] {
  const knownProviders = new Set<string>(REMOTE_PROVIDERS);
  const providerOrder = new Map(REMOTE_PROVIDERS.map((provider, index) => [provider, index]));
  const rows = db.sqlite
    .prepare(
      `SELECT pc.provider, pc.enabled, pc.base_url, pc.api_key_encrypted, pc.timeout_ms, pc.updated_at,
              pc.api_format,
              COUNT(pk.id) AS key_count
       FROM provider_configs pc
       LEFT JOIN provider_keys pk ON pk.provider = pc.provider
       GROUP BY pc.provider
       ORDER BY pc.provider`,
    )
    .all() as unknown as ProviderConfigRow[];
  return rows
    .filter((row) => knownProviders.has(row.provider))
    .map(mapProviderConfig)
    .sort(
      (left, right) =>
        (providerOrder.get(left.provider) ?? Number.MAX_SAFE_INTEGER) -
        (providerOrder.get(right.provider) ?? Number.MAX_SAFE_INTEGER),
    );
}

export function getProviderConfig(
  db: AppDatabase,
  provider: RemoteProvider,
): ProviderConfigRecord | null {
  const row = db.sqlite
    .prepare(
      `SELECT pc.provider, pc.enabled, pc.base_url, pc.api_key_encrypted, pc.timeout_ms, pc.updated_at,
              pc.api_format,
              COUNT(pk.id) AS key_count
       FROM provider_configs pc
       LEFT JOIN provider_keys pk ON pk.provider = pc.provider
       WHERE pc.provider = ?
       GROUP BY pc.provider`,
    )
    .get(provider) as ProviderConfigRow | undefined;
  return row ? mapProviderConfig(row) : null;
}

export function saveProviderConfig(
  db: AppDatabase,
  provider: RemoteProvider,
  payload: Pick<ProviderConfigRecord, "enabled" | "baseUrl" | "timeoutMs" | "apiFormat"> & {
    apiKey?: string;
    encryptionKey: string;
  },
): void {
  const current = db.sqlite
    .prepare("SELECT api_key_encrypted, api_format FROM provider_configs WHERE provider = ?")
    .get(provider) as { api_key_encrypted: string; api_format?: string } | undefined;
  const encryptedApiKey =
    payload.apiKey === undefined
      ? (current?.api_key_encrypted ?? "")
      : payload.apiKey
        ? encryptSecret(payload.apiKey, payload.encryptionKey)
        : "";
  const apiFormat =
    provider === SEARCH_ENGINE_PROVIDER
      ? payload.apiFormat ?? "openai_chat_completions"
      : current?.api_format ?? "openai_chat_completions";
  db.sqlite
    .prepare(
      `INSERT INTO provider_configs (provider, enabled, base_url, api_key_encrypted, api_format, timeout_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         enabled = excluded.enabled,
         base_url = excluded.base_url,
         api_key_encrypted = excluded.api_key_encrypted,
         api_format = excluded.api_format,
         timeout_ms = excluded.timeout_ms,
         updated_at = excluded.updated_at`,
    )
    .run(
      provider,
      payload.enabled ? 1 : 0,
      payload.baseUrl,
      encryptedApiKey,
      apiFormat,
      payload.timeoutMs,
      db.now(),
    );
}

export function getProviderApiKey(
  db: AppDatabase,
  provider: RemoteProvider,
  encryptionKey: string,
): string | null {
  const row = db.sqlite
    .prepare("SELECT api_key_encrypted FROM provider_configs WHERE provider = ?")
    .get(provider) as { api_key_encrypted: string } | undefined;
  if (!row?.api_key_encrypted) {
    return null;
  }
  return decryptSecret(row.api_key_encrypted, encryptionKey);
}

export function listProviderKeys(
  db: AppDatabase,
  provider?: KeyPoolProvider,
): ProviderKeyRecord[] {
  const sql = provider
    ? "SELECT * FROM provider_keys WHERE provider = ? ORDER BY created_at DESC"
    : "SELECT * FROM provider_keys ORDER BY created_at DESC";
  const rows = provider
    ? ((db.sqlite.prepare(sql).all(provider) as unknown as ProviderKeyRow[]) ?? [])
    : ((db.sqlite.prepare(sql).all() as unknown as ProviderKeyRow[]) ?? []);
  return rows.map(mapProviderKey);
}

export function importKeys(
  db: AppDatabase,
  provider: KeyPoolProvider,
  rawKeys: string[],
  tags: string[],
  encryptionKey: string,
): { inserted: number; skipped: number } {
  const stmt = db.sqlite.prepare(
    `INSERT OR IGNORE INTO provider_keys
      (id, provider, name, fingerprint, encrypted_key, enabled, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  );

  let inserted = 0;
  let skipped = 0;
  const now = db.now();
  for (const secret of rawKeys) {
    const trimmed = secret.trim();
    if (!trimmed) {
      continue;
    }
    const fingerprint = fingerprintSecret(trimmed);
    const result = stmt.run(
      nanoid(),
      provider,
      `${provider}-${fingerprint}`,
      fingerprint,
      encryptSecret(trimmed, encryptionKey),
      JSON.stringify(tags),
      now,
      now,
    );
    if (result.changes > 0) {
      inserted += 1;
      continue;
    }
    skipped += 1;
  }
  return { inserted, skipped };
}

export function setKeysEnabled(db: AppDatabase, ids: string[], enabled: boolean): number {
  const stmt = db.sqlite.prepare(
    "UPDATE provider_keys SET enabled = ?, updated_at = ? WHERE id = ?",
  );
  let changed = 0;
  const now = db.now();
  for (const id of ids) {
    changed += Number(stmt.run(enabled ? 1 : 0, now, id).changes);
  }
  return changed;
}

export function deleteKeys(db: AppDatabase, ids: string[]): number {
  const stmt = db.sqlite.prepare("DELETE FROM provider_keys WHERE id = ?");
  let changed = 0;
  for (const id of ids) {
    changed += Number(stmt.run(id).changes);
  }
  return changed;
}

export function getCandidateKeys(
  db: AppDatabase,
  provider: KeyPoolProvider,
  encryptionKey: string,
  includeCoolingDown = false,
): Array<ProviderKeyRecord & { secret: string }> {
  const rows = db.sqlite
    .prepare(
      `SELECT * FROM provider_keys
       WHERE provider = ? AND enabled = 1
         AND (? OR cooldown_until IS NULL OR cooldown_until <= ?)
       ORDER BY COALESCE(last_used_at, created_at) ASC, created_at ASC`,
    )
    .all(provider, Number(includeCoolingDown), db.now()) as unknown as ProviderKeyRow[];

  return rows.map((row) => ({
    ...mapProviderKey(row),
    secret: decryptSecret(row.encrypted_key, encryptionKey),
  }));
}

export function getProviderKeyById(
  db: AppDatabase,
  id: string,
  encryptionKey: string,
): (ProviderKeyRecord & { secret: string }) | null {
  const row = db.sqlite
    .prepare("SELECT * FROM provider_keys WHERE id = ?")
    .get(id) as ProviderKeyRow | undefined;
  if (!row) {
    return null;
  }
  return {
    ...mapProviderKey(row),
    secret: decryptSecret(row.encrypted_key, encryptionKey),
  };
}

export function markKeyUsage(
  db: AppDatabase,
  id: string,
  statusCode: number | null,
  errorSummary: string | null,
  cooldownMs = 0,
): void {
  const now = db.now();
  const cooldownUntil = cooldownMs ? new Date(Date.parse(now) + cooldownMs).toISOString() : null;
  db.sqlite
    .prepare(
      `UPDATE provider_keys
       SET last_used_at = ?, last_status_code = ?, last_error = ?, updated_at = ?, cooldown_until = ?
       WHERE id = ?`,
    )
    .run(now, statusCode, errorSummary, now, cooldownUntil, id);
}
