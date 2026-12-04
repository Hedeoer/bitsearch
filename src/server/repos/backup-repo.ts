import { randomUUID } from "node:crypto";
import type {
  BackupAlertSummary,
  BackupConfigRecord,
  BackupConfigSource,
  BackupRunRecord,
  BackupRunStatus,
  BackupRunTrigger,
  BackupSchedulePreset,
  UpdateBackupConfigPayload,
} from "../../shared/contracts.js";
import type { BootstrapConfig } from "../bootstrap.js";
import type { AppDatabase } from "../db/database.js";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";
import {
  getNextCronRun,
  getServerTimezone,
  inferSchedulePreset,
  parseCronExpression,
  resolveCronExpression,
  SCHEDULE_PRESET_CRONS,
} from "../lib/cron.js";
import { saveSystemSetting } from "./settings-repo.js";

export const BACKUP_CONFIG_SETTING_KEY = "backup_config";
const DEFAULT_BACKUP_REGION = "us-east-1";
const DEFAULT_BACKUP_PREFIX = "bitsearch/backups/";
const DEFAULT_BACKUP_RETENTION = 30;
const SECRET_PREVIEW_MASK = "********";
const SECRET_PREVIEW_SUFFIX_LENGTH = 4;

export interface StoredBackupConfig {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKeyEncrypted: string;
  forcePathStyle: boolean;
  schedulePreset: BackupSchedulePreset;
  cronExpression: string;
  retentionCount: number;
  updatedAt: string;
}

export interface ResolvedBackupConfig {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  schedulePreset: BackupSchedulePreset;
  cronExpression: string;
  retentionCount: number;
  source: BackupConfigSource;
  updatedAt: string | null;
}

export function normalizeBackupPrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed ? `${trimmed}/` : "";
}

function createSecretPreview(secret: string): string | null {
  const trimmed = secret.trim();
  if (!trimmed) {
    return null;
  }
  return `${SECRET_PREVIEW_MASK}${trimmed.slice(-SECRET_PREVIEW_SUFFIX_LENGTH)}`;
}

export function getStoredBackupConfigRow(db: AppDatabase): StoredBackupConfig | null {
  const row = db.sqlite
    .prepare("SELECT value FROM system_settings WHERE key = ?")
    .get(BACKUP_CONFIG_SETTING_KEY) as { value: string } | undefined;
  if (!row) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredBackupConfig>;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const cronExpression = typeof parsed.cronExpression === "string" && parsed.cronExpression.trim()
      ? parsed.cronExpression.trim()
      : SCHEDULE_PRESET_CRONS.daily_0300;
    const schedulePreset =
      parsed.schedulePreset === "every_6h"
      || parsed.schedulePreset === "every_12h"
      || parsed.schedulePreset === "daily_0300"
      || parsed.schedulePreset === "custom"
        ? parsed.schedulePreset
        : inferSchedulePreset(cronExpression);
    return {
      enabled: Boolean(parsed.enabled),
      endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : "",
      region: typeof parsed.region === "string" && parsed.region.trim()
        ? parsed.region.trim()
        : DEFAULT_BACKUP_REGION,
      bucket: typeof parsed.bucket === "string" ? parsed.bucket : "",
      prefix: typeof parsed.prefix === "string" ? normalizeBackupPrefix(parsed.prefix) : DEFAULT_BACKUP_PREFIX,
      accessKeyId: typeof parsed.accessKeyId === "string" ? parsed.accessKeyId : "",
      secretAccessKeyEncrypted:
        typeof parsed.secretAccessKeyEncrypted === "string" ? parsed.secretAccessKeyEncrypted : "",
      forcePathStyle: Boolean(parsed.forcePathStyle),
      schedulePreset,
      cronExpression,
      retentionCount:
        typeof parsed.retentionCount === "number" && Number.isInteger(parsed.retentionCount) && parsed.retentionCount >= 1
          ? parsed.retentionCount
          : DEFAULT_BACKUP_RETENTION,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

function hasAnyEnvBackupConfig(bootstrap: BootstrapConfig): boolean {
  const env = bootstrap.backupEnv;
  if (!env) {
    return false;
  }
  return Boolean(
    env.endpoint
    || env.bucket
    || env.accessKeyId
    || env.secretAccessKey,
  );
}

export function hasCompleteEnvBackupConfig(bootstrap: BootstrapConfig): boolean {
  const env = bootstrap.backupEnv;
  if (!env) {
    return false;
  }
  return Boolean(env.bucket && env.accessKeyId && env.secretAccessKey);
}

export function getResolvedBackupConfig(
  db: AppDatabase,
  bootstrap: BootstrapConfig,
): ResolvedBackupConfig {
  const stored = getStoredBackupConfigRow(db);
  if (stored) {
    let secretAccessKey = "";
    if (stored.secretAccessKeyEncrypted) {
      secretAccessKey = decryptSecret(stored.secretAccessKeyEncrypted, bootstrap.encryptionKey);
    }
    return {
      enabled: stored.enabled,
      endpoint: stored.endpoint,
      region: stored.region,
      bucket: stored.bucket,
      prefix: stored.prefix,
      accessKeyId: stored.accessKeyId,
      secretAccessKey,
      forcePathStyle: stored.forcePathStyle,
      schedulePreset: stored.schedulePreset,
      cronExpression: stored.cronExpression,
      retentionCount: stored.retentionCount,
      source: "database",
      updatedAt: stored.updatedAt || null,
    };
  }

  const env = bootstrap.backupEnv;
  const cronExpression = env?.cronExpression?.trim() || SCHEDULE_PRESET_CRONS.daily_0300;
  let validCron: string;
  try {
    validCron = parseCronExpression(cronExpression).expression;
  } catch {
    validCron = SCHEDULE_PRESET_CRONS.daily_0300;
  }

  return {
    enabled: env?.enabled ?? false,
    endpoint: env?.endpoint ?? "",
    region: env?.region ?? DEFAULT_BACKUP_REGION,
    bucket: env?.bucket ?? "",
    prefix: env?.prefix !== undefined ? normalizeBackupPrefix(env.prefix) : DEFAULT_BACKUP_PREFIX,
    accessKeyId: env?.accessKeyId ?? "",
    secretAccessKey: env?.secretAccessKey ?? "",
    forcePathStyle: env?.forcePathStyle ?? true,
    schedulePreset: inferSchedulePreset(validCron),
    cronExpression: validCron,
    retentionCount: env?.retentionCount ?? DEFAULT_BACKUP_RETENTION,
    source: hasAnyEnvBackupConfig(bootstrap) ? "env" : "default",
    updatedAt: null,
  };
}

export function getBackupConfigRecord(
  db: AppDatabase,
  bootstrap: BootstrapConfig,
): BackupConfigRecord {
  const resolved = getResolvedBackupConfig(db, bootstrap);
  let nextRunAt: string | null = null;
  if (resolved.enabled) {
    try {
      nextRunAt = getNextCronRun(resolved.cronExpression).toISOString();
    } catch {
      nextRunAt = null;
    }
  }
  return {
    enabled: resolved.enabled,
    endpoint: resolved.endpoint,
    region: resolved.region,
    bucket: resolved.bucket,
    prefix: resolved.prefix,
    accessKeyId: resolved.accessKeyId,
    hasSecretAccessKey: Boolean(resolved.secretAccessKey),
    secretAccessKeyPreview: createSecretPreview(resolved.secretAccessKey),
    forcePathStyle: resolved.forcePathStyle,
    schedulePreset: resolved.schedulePreset,
    cronExpression: resolved.cronExpression,
    retentionCount: resolved.retentionCount,
    source: resolved.source,
    serverTimezone: getServerTimezone(),
    nextRunAt,
    updatedAt: resolved.updatedAt,
  };
}

export function saveBackupConfig(
  db: AppDatabase,
  bootstrap: BootstrapConfig,
  payload: UpdateBackupConfigPayload,
): BackupConfigRecord {
  const existing = getResolvedBackupConfig(db, bootstrap);
  const effectiveSecret = payload.secretAccessKey?.trim()
    ? payload.secretAccessKey.trim()
    : existing.secretAccessKey;
  const cronExpression = resolveCronExpression(payload.schedulePreset, payload.cronExpression);
  const now = db.now();

  const stored: StoredBackupConfig = {
    enabled: payload.enabled,
    endpoint: payload.endpoint,
    region: payload.region,
    bucket: payload.bucket,
    prefix: normalizeBackupPrefix(payload.prefix),
    accessKeyId: payload.accessKeyId,
    secretAccessKeyEncrypted: effectiveSecret
      ? encryptSecret(effectiveSecret, bootstrap.encryptionKey)
      : "",
    forcePathStyle: payload.forcePathStyle,
    schedulePreset: payload.schedulePreset,
    cronExpression,
    retentionCount: payload.retentionCount,
    updatedAt: now,
  };

  saveSystemSetting(db, BACKUP_CONFIG_SETTING_KEY, stored);
  return getBackupConfigRecord(db, bootstrap);
}

export interface RecordBackupRunInput {
  trigger: BackupRunTrigger;
  status: BackupRunStatus;
  objectKey?: string | null;
  sizeBytes?: number | null;
  durationMs: number;
  attempts?: number;
  prunedCount?: number;
  errorMessage?: string | null;
  createdAt?: string;
}

function mapBackupRunRow(row: Record<string, unknown>): BackupRunRecord {
  return {
    id: String(row.id),
    trigger: row.trigger as BackupRunTrigger,
    status: row.status as BackupRunStatus,
    objectKey: row.object_key == null ? null : String(row.object_key),
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    durationMs: Number(row.duration_ms),
    attempts: Number(row.attempts ?? 1),
    prunedCount: Number(row.pruned_count ?? 0),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: String(row.created_at),
  };
}

export function recordBackupRun(
  db: AppDatabase,
  input: RecordBackupRunInput,
): BackupRunRecord {
  const id = randomUUID();
  const createdAt = input.createdAt ?? db.now();
  const attempts = Math.max(1, input.attempts ?? 1);
  const prunedCount = Math.max(0, input.prunedCount ?? 0);

  db.sqlite
    .prepare(
      `INSERT INTO backup_runs (
         id, trigger, status, object_key, size_bytes, duration_ms,
         attempts, pruned_count, error_message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.trigger,
      input.status,
      input.objectKey ?? null,
      input.sizeBytes ?? null,
      Math.max(0, Math.round(input.durationMs)),
      attempts,
      prunedCount,
      input.errorMessage ?? null,
      createdAt,
    );

  // Keep latest 200 backup audit records
  db.sqlite
    .prepare(
      `DELETE FROM backup_runs
       WHERE id NOT IN (
         SELECT id FROM backup_runs ORDER BY created_at DESC LIMIT 200
       )`,
    )
    .run();

  return {
    id,
    trigger: input.trigger,
    status: input.status,
    objectKey: input.objectKey ?? null,
    sizeBytes: input.sizeBytes ?? null,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    attempts,
    prunedCount,
    errorMessage: input.errorMessage ?? null,
    createdAt,
  };
}

export function listBackupRuns(
  db: AppDatabase,
  limit = 30,
): BackupRunRecord[] {
  const boundedLimit = Math.max(1, Math.min(limit, 100));
  const rows = db.sqlite
    .prepare(
      `SELECT *
       FROM backup_runs
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(boundedLimit) as Record<string, unknown>[];
  return rows.map(mapBackupRunRow);
}

export function getBackupAlertSummary(
  db: AppDatabase,
  bootstrap: BootstrapConfig,
): BackupAlertSummary {
  const config = getResolvedBackupConfig(db, bootstrap);
  const lastScheduled = db.sqlite
    .prepare(
      `SELECT status, error_message, created_at
       FROM backup_runs
       WHERE trigger = 'scheduled'
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get() as { status: BackupRunStatus; error_message: string | null; created_at: string } | undefined;

  const lastSuccess = db.sqlite
    .prepare(
      `SELECT created_at
       FROM backup_runs
       WHERE trigger IN ('scheduled', 'manual') AND status = 'success'
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get() as { created_at: string } | undefined;

  return {
    enabled: config.enabled,
    lastScheduledStatus: lastScheduled?.status ?? null,
    lastScheduledAt: lastScheduled?.created_at ?? null,
    lastScheduledError: lastScheduled?.error_message ?? null,
    lastSuccessAt: lastSuccess?.created_at ?? null,
  };
}
