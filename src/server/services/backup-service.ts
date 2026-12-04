import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  BackupConnectionTestPayload,
  BackupConnectionTestResult,
  BackupRestoreResult,
  BackupRunResult,
  BackupRunTrigger,
  BackupSnapshotRecord,
} from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import type { BootstrapConfig } from "../bootstrap.js";
import {
  applyMigrations,
  reopenDatabase,
  type AppDatabase,
} from "../db/database.js";
import { SCHEMA_SQL } from "../db/schema.js";
import {
  BackupArchiveError,
  decodeBackupArchive,
  encodeBackupArchive,
  inspectBackupArchive,
} from "../lib/backup-archive.js";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";
import { AppHttpError } from "../lib/http.js";
import { persistRuntimeSecrets } from "../lib/runtime-secrets.js";
import { broadcastToolListChanged } from "../mcp/transport-router.js";
import {
  BACKUP_CONFIG_SETTING_KEY,
  getResolvedBackupConfig,
  getStoredBackupConfigRow,
  hasCompleteEnvBackupConfig,
  normalizeBackupPrefix,
  recordBackupRun,
  type StoredBackupConfig,
} from "../repos/backup-repo.js";
import { invalidateDashboardSummaryCache } from "./dashboard-cache.js";
import {
  BACKUP_FILE_EXTENSION,
  createBackupStorage,
  type S3StorageSettings,
} from "./backup-s3-client.js";

const PRE_RESTORE_FILENAME_PREFIX = "bitsearch.db.pre-restore-";
const PRE_RESTORE_FILENAME_SUFFIX = ".bak";
const MAX_PRE_RESTORE_FILES = 3;
const DEFAULT_SCHEDULED_RETRY_DELAYS_MS = [5_000, 15_000];

let backupOperationInFlight = false;

function formatUtcFileStamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function buildBackupObjectKey(prefix: string, now: Date): string {
  const normalizedPrefix = normalizeBackupPrefix(prefix);
  const stamp = formatUtcFileStamp(now);
  const shortId = randomUUID().slice(0, 8);
  return `${normalizedPrefix}bitsearch-${stamp}-${shortId}${BACKUP_FILE_EXTENSION}`;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof AppHttpError) {
    return error.message || error.code;
  }
  if (error instanceof BackupArchiveError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function removeFileQuietly(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

function removeSqliteSidecars(dbPath: string): void {
  removeFileQuietly(`${dbPath}-wal`);
  removeFileQuietly(`${dbPath}-shm`);
}

function requireCompleteS3Settings(settings: S3StorageSettings): S3StorageSettings {
  if (!settings.bucket.trim() || !settings.accessKeyId.trim() || !settings.secretAccessKey.trim()) {
    throw new AppHttpError(400, "backup_s3_not_configured");
  }
  return {
    ...settings,
    endpoint: settings.endpoint.trim(),
    region: settings.region.trim() || "us-east-1",
    bucket: settings.bucket.trim(),
    prefix: normalizeBackupPrefix(settings.prefix),
    accessKeyId: settings.accessKeyId.trim(),
    secretAccessKey: settings.secretAccessKey.trim(),
  };
}

export function getActiveS3Settings(
  db: AppDatabase,
  bootstrap: BootstrapConfig,
): S3StorageSettings {
  const config = getResolvedBackupConfig(db, bootstrap);
  return requireCompleteS3Settings({
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    prefix: config.prefix,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    forcePathStyle: config.forcePathStyle,
  });
}

export function createEncryptedDatabaseSnapshot(
  db: AppDatabase,
  databasePath: string,
  encryptionKey: string,
): { archive: Buffer; fileName: string } {
  const dbDir = path.dirname(databasePath);
  fs.mkdirSync(dbDir, { recursive: true });
  const tempPath = path.join(dbDir, `.bitsearch-snapshot-${randomUUID()}.db`);
  const now = new Date();

  try {
    db.sqlite.prepare("VACUUM INTO ?").run(tempPath);
    const sqliteBytes = fs.readFileSync(tempPath);
    const archive = encodeBackupArchive(sqliteBytes, encryptionKey, {
      createdAt: now.toISOString(),
    });
    const fileName = `bitsearch-${formatUtcFileStamp(now)}${BACKUP_FILE_EXTENSION}`;
    return { archive, fileName };
  } finally {
    removeFileQuietly(tempPath);
    removeSqliteSidecars(tempPath);
  }
}

export async function testBackupConnection(
  context: AppContext,
  payload: BackupConnectionTestPayload,
): Promise<BackupConnectionTestResult> {
  const startedAt = Date.now();
  const existing = getResolvedBackupConfig(context.db, context.bootstrap);
  const secretAccessKey = payload.useSavedSecret
    ? existing.secretAccessKey
    : (payload.secretAccessKey?.trim() ?? "");

  try {
    const settings = requireCompleteS3Settings({
      endpoint: payload.endpoint,
      region: payload.region,
      bucket: payload.bucket,
      prefix: payload.prefix,
      accessKeyId: payload.accessKeyId,
      secretAccessKey,
      forcePathStyle: payload.forcePathStyle,
    });
    const storage = createBackupStorage(settings);
    const result = await storage.testConnection();
    return {
      ok: true,
      message: `Connected to bucket "${settings.bucket}" (${result.snapshotCount} existing snapshot${result.snapshotCount === 1 ? "" : "s"}).`,
      durationMs: Date.now() - startedAt,
      snapshotCount: result.snapshotCount,
    };
  } catch (error) {
    return {
      ok: false,
      message: formatErrorMessage(error),
      durationMs: Date.now() - startedAt,
      snapshotCount: 0,
    };
  }
}

export async function listRemoteBackupSnapshots(
  context: AppContext,
): Promise<BackupSnapshotRecord[]> {
  const settings = getActiveS3Settings(context.db, context.bootstrap);
  const storage = createBackupStorage(settings);
  return storage.listBackupObjects();
}

export async function downloadRemoteBackupSnapshot(
  context: AppContext,
  objectKey: string,
): Promise<{ fileName: string; buffer: Buffer }> {
  const settings = getActiveS3Settings(context.db, context.bootstrap);
  const storage = createBackupStorage(settings);
  const buffer = await storage.getBackupObject(objectKey);
  return {
    fileName: path.posix.basename(objectKey),
    buffer,
  };
}

export async function deleteRemoteBackupSnapshot(
  context: AppContext,
  objectKey: string,
): Promise<void> {
  const settings = getActiveS3Settings(context.db, context.bootstrap);
  const storage = createBackupStorage(settings);
  await storage.deleteBackupObject(objectKey);
}

export async function runBackupToS3(
  context: AppContext,
  trigger: Extract<BackupRunTrigger, "scheduled" | "manual">,
  options?: {
    retryDelaysMs?: number[];
  },
): Promise<BackupRunResult> {
  if (backupOperationInFlight) {
    throw new AppHttpError(409, "backup_operation_in_progress");
  }

  backupOperationInFlight = true;
  const startedAt = Date.now();
  const retryDelays = trigger === "scheduled"
    ? (options?.retryDelaysMs ?? DEFAULT_SCHEDULED_RETRY_DELAYS_MS)
    : [];
  const maxAttempts = 1 + retryDelays.length;

  let attempts = 0;
  let lastError: unknown = null;

  try {
    const config = getResolvedBackupConfig(context.db, context.bootstrap);
    const settings = requireCompleteS3Settings({
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      prefix: config.prefix,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      forcePathStyle: config.forcePathStyle,
    });
    const storage = createBackupStorage(settings);

    const { archive } = createEncryptedDatabaseSnapshot(
      context.db,
      context.bootstrap.databasePath,
      context.bootstrap.encryptionKey,
    );
    const objectKey = buildBackupObjectKey(settings.prefix, new Date());

    let uploadedSnapshot: BackupSnapshotRecord | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      try {
        uploadedSnapshot = await storage.putBackupObject(objectKey, archive);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          const delayMs = retryDelays[attempt - 1] ?? 0;
          if (delayMs > 0) {
            await sleep(delayMs);
          }
        }
      }
    }

    if (!uploadedSnapshot) {
      const errorMessage = formatErrorMessage(lastError);
      const run = recordBackupRun(context.db, {
        trigger,
        status: "failed",
        objectKey,
        sizeBytes: archive.length,
        durationMs: Date.now() - startedAt,
        attempts,
        prunedCount: 0,
        errorMessage,
      });
      invalidateDashboardSummaryCache();
      return { run, snapshot: null };
    }

    // Prune older snapshots ONLY after the new backup has uploaded cleanly.
    let prunedCount = 0;
    try {
      const snapshots = await storage.listBackupObjects();
      const stale = snapshots.slice(Math.max(1, config.retentionCount));
      for (const item of stale) {
        if (item.key === uploadedSnapshot.key) {
          continue;
        }
        try {
          await storage.deleteBackupObject(item.key);
          prunedCount += 1;
        } catch (pruneError) {
          console.error(`Failed to prune old backup ${item.key}`, pruneError);
        }
      }
    } catch (listError) {
      console.error("Failed to list remote backups for retention pruning", listError);
    }

    const run = recordBackupRun(context.db, {
      trigger,
      status: "success",
      objectKey: uploadedSnapshot.key,
      sizeBytes: uploadedSnapshot.sizeBytes,
      durationMs: Date.now() - startedAt,
      attempts,
      prunedCount,
      errorMessage: null,
    });
    invalidateDashboardSummaryCache();
    return { run, snapshot: uploadedSnapshot };
  } catch (error) {
    const errorMessage = formatErrorMessage(error);
    const run = recordBackupRun(context.db, {
      trigger,
      status: "failed",
      objectKey: null,
      sizeBytes: null,
      durationMs: Date.now() - startedAt,
      attempts: Math.max(1, attempts),
      prunedCount: 0,
      errorMessage,
    });
    invalidateDashboardSummaryCache();
    if (error instanceof AppHttpError) {
      throw error;
    }
    return { run, snapshot: null };
  } finally {
    backupOperationInFlight = false;
  }
}

function verifyAndReencryptRestoredSqlite(
  sqlite: DatabaseSync,
  decryptKey: string,
  targetEncryptionKey: string,
): {
  reencrypted: boolean;
  stats: BackupRestoreResult["restoredStats"];
} {
  const integrityRow = sqlite.prepare("PRAGMA integrity_check").get() as
    | { integrity_check: string }
    | undefined;
  if (!integrityRow || integrityRow.integrity_check.toLowerCase() !== "ok") {
    throw new AppHttpError(400, "corrupted_backup_sqlite");
  }

  sqlite.exec(SCHEMA_SQL);
  applyMigrations(sqlite);

  const providerConfigRows = sqlite
    .prepare("SELECT provider, api_key_encrypted FROM provider_configs WHERE api_key_encrypted <> ''")
    .all() as Array<{ provider: string; api_key_encrypted: string }>;

  const providerKeyRows = sqlite
    .prepare("SELECT id, encrypted_key FROM provider_keys")
    .all() as Array<{ id: string; encrypted_key: string }>;

  const backupConfigRow = sqlite
    .prepare("SELECT value FROM system_settings WHERE key = ?")
    .get(BACKUP_CONFIG_SETTING_KEY) as { value: string } | undefined;

  const decryptedProviderConfigs: Array<{ provider: string; plaintext: string }> = [];
  const decryptedProviderKeys: Array<{ id: string; plaintext: string }> = [];
  let parsedBackupConfig: StoredBackupConfig | null = null;
  let decryptedS3Secret = "";

  try {
    for (const row of providerConfigRows) {
      decryptedProviderConfigs.push({
        provider: row.provider,
        plaintext: decryptSecret(row.api_key_encrypted, decryptKey),
      });
    }
    for (const row of providerKeyRows) {
      decryptedProviderKeys.push({
        id: row.id,
        plaintext: decryptSecret(row.encrypted_key, decryptKey),
      });
    }
    if (backupConfigRow) {
      const parsed = JSON.parse(backupConfigRow.value) as StoredBackupConfig;
      if (parsed && typeof parsed === "object") {
        parsedBackupConfig = parsed;
        if (parsed.secretAccessKeyEncrypted) {
          decryptedS3Secret = decryptSecret(parsed.secretAccessKeyEncrypted, decryptKey);
        }
      }
    }
  } catch {
    throw new AppHttpError(400, "invalid_backup_encryption_key");
  }

  const needsReencrypt = decryptKey !== targetEncryptionKey;
  if (needsReencrypt) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const updateProviderConfig = sqlite.prepare(
        "UPDATE provider_configs SET api_key_encrypted = ? WHERE provider = ?",
      );
      for (const item of decryptedProviderConfigs) {
        updateProviderConfig.run(encryptSecret(item.plaintext, targetEncryptionKey), item.provider);
      }

      const updateProviderKey = sqlite.prepare(
        "UPDATE provider_keys SET encrypted_key = ? WHERE id = ?",
      );
      for (const item of decryptedProviderKeys) {
        updateProviderKey.run(encryptSecret(item.plaintext, targetEncryptionKey), item.id);
      }

      if (parsedBackupConfig && parsedBackupConfig.secretAccessKeyEncrypted) {
        const updatedBackupConfig: StoredBackupConfig = {
          ...parsedBackupConfig,
          secretAccessKeyEncrypted: encryptSecret(decryptedS3Secret, targetEncryptionKey),
        };
        sqlite
          .prepare("UPDATE system_settings SET value = ? WHERE key = ?")
          .run(JSON.stringify(updatedBackupConfig), BACKUP_CONFIG_SETTING_KEY);
      }

      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  const countTable = (table: string): number => {
    const row = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
    return Number(row.count ?? 0);
  };

  return {
    reencrypted: needsReencrypt,
    stats: {
      providerConfigs: countTable("provider_configs"),
      providerKeys: countTable("provider_keys"),
      systemSettings: countTable("system_settings"),
      requestLogs: countTable("request_logs"),
    },
  };
}

function createPreRestoreSafetyBackup(
  db: AppDatabase,
  databasePath: string,
): string {
  const dbDir = path.dirname(databasePath);
  const stamp = formatUtcFileStamp(new Date());
  const preRestorePath = path.join(
    dbDir,
    `${PRE_RESTORE_FILENAME_PREFIX}${stamp}-${randomUUID().slice(0, 6)}${PRE_RESTORE_FILENAME_SUFFIX}`,
  );
  db.sqlite.prepare("VACUUM INTO ?").run(preRestorePath);

  // Retain at most MAX_PRE_RESTORE_FILES local pre-restore safety copies.
  const entries = fs
    .readdirSync(dbDir)
    .filter(
      (name) =>
        name.startsWith(PRE_RESTORE_FILENAME_PREFIX)
        && name.endsWith(PRE_RESTORE_FILENAME_SUFFIX),
    )
    .sort()
    .reverse();

  for (const staleName of entries.slice(MAX_PRE_RESTORE_FILES)) {
    removeFileQuietly(path.join(dbDir, staleName));
  }

  return preRestorePath;
}

export interface RestoreBackupOptions {
  trigger: Extract<BackupRunTrigger, "restore_s3" | "restore_upload" | "restore_cli">;
  sourceLabel: string;
  oldEncryptionKey?: string;
  preserveCurrentS3Config?: boolean;
}

export async function restoreFromBackupArchive(
  context: AppContext,
  archiveBuffer: Buffer,
  options: RestoreBackupOptions,
): Promise<BackupRestoreResult> {
  if (backupOperationInFlight) {
    throw new AppHttpError(409, "backup_operation_in_progress");
  }

  backupOperationInFlight = true;
  const startedAt = Date.now();
  const dbDir = path.dirname(context.bootstrap.databasePath);
  fs.mkdirSync(dbDir, { recursive: true });
  const tempPath = path.join(dbDir, `.bitsearch-restore-${randomUUID()}.db`);

  try {
    // 1. Inspect and decrypt archive before touching live DB
    let decoded;
    const decryptKey = options.oldEncryptionKey?.trim() || context.bootstrap.encryptionKey;
    try {
      inspectBackupArchive(archiveBuffer);
      decoded = decodeBackupArchive(archiveBuffer, decryptKey);
    } catch (error) {
      if (error instanceof BackupArchiveError) {
        throw new AppHttpError(400, error.code);
      }
      throw error;
    }

    // 2. Write and validate candidate SQLite DB in isolation
    fs.writeFileSync(tempPath, decoded.sqliteBuffer);
    const currentStoredBackupConfig = getStoredBackupConfigRow(context.db);
    const hasWorkingEnvBackupConfig = hasCompleteEnvBackupConfig(context.bootstrap);
    const shouldPreserveS3 = options.preserveCurrentS3Config ?? true;

    let reencrypted = false;
    let stats: BackupRestoreResult["restoredStats"];
    let preservedCurrentS3Config = false;

    const candidate = new DatabaseSync(tempPath);
    try {
      const checked = verifyAndReencryptRestoredSqlite(
        candidate,
        decryptKey,
        context.bootstrap.encryptionKey,
      );
      reencrypted = checked.reencrypted;
      stats = checked.stats;

      if (shouldPreserveS3) {
        if (currentStoredBackupConfig) {
          candidate
            .prepare(
              `INSERT INTO system_settings (key, value, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .run(
              BACKUP_CONFIG_SETTING_KEY,
              JSON.stringify(currentStoredBackupConfig),
              currentStoredBackupConfig.updatedAt || new Date().toISOString(),
            );
          preservedCurrentS3Config = true;
        } else if (hasWorkingEnvBackupConfig) {
          candidate
            .prepare("DELETE FROM system_settings WHERE key = ?")
            .run(BACKUP_CONFIG_SETTING_KEY);
          preservedCurrentS3Config = true;
        }
      }

      // Collapse WAL into the single candidate file before atomic rename
      candidate.exec("PRAGMA journal_mode = DELETE;");
    } finally {
      candidate.close();
      removeSqliteSidecars(tempPath);
    }

    // 3. Create pre-restore safety snapshot of live DB
    const preRestoreSnapshotPath = createPreRestoreSafetyBackup(
      context.db,
      context.bootstrap.databasePath,
    );

    // 4. Synchronous atomic hot-swap (no await between close -> rename -> reopen!)
    context.db.sqlite.close();
    try {
      removeSqliteSidecars(context.bootstrap.databasePath);
      fs.renameSync(tempPath, context.bootstrap.databasePath);
      reopenDatabase(context.db, context.bootstrap);
      persistRuntimeSecrets(context.bootstrap.runtimeSecrets);
    } catch (swapError) {
      // Best-effort rollback from pre-restore snapshot
      try {
        removeSqliteSidecars(context.bootstrap.databasePath);
        fs.copyFileSync(preRestoreSnapshotPath, context.bootstrap.databasePath);
        reopenDatabase(context.db, context.bootstrap);
      } catch (rollbackError) {
        console.error("Failed to roll back database after hot-swap error", rollbackError);
      }
      throw swapError;
    }

    // 5. Post-restore live synchronization
    recordBackupRun(context.db, {
      trigger: options.trigger,
      status: "success",
      objectKey: options.sourceLabel,
      sizeBytes: archiveBuffer.length,
      durationMs: Date.now() - startedAt,
      attempts: 1,
      prunedCount: 0,
      errorMessage: null,
    });
    invalidateDashboardSummaryCache();
    broadcastToolListChanged(context);
    context.backupScheduler?.reload();

    return {
      restoredFrom: options.sourceLabel,
      backupCreatedAt: decoded.header.createdAt,
      reencrypted,
      preservedCurrentS3Config,
      preRestoreSnapshotPath,
      restoredStats: stats,
    };
  } catch (error) {
    try {
      recordBackupRun(context.db, {
        trigger: options.trigger,
        status: "failed",
        objectKey: options.sourceLabel,
        sizeBytes: archiveBuffer.length,
        durationMs: Date.now() - startedAt,
        attempts: 1,
        prunedCount: 0,
        errorMessage: formatErrorMessage(error),
      });
      invalidateDashboardSummaryCache();
    } catch {
      // Ignore audit failures if DB was unavailable
    }
    throw error;
  } finally {
    removeFileQuietly(tempPath);
    removeSqliteSidecars(tempPath);
    backupOperationInFlight = false;
  }
}

export async function restoreFromRemoteS3Snapshot(
  context: AppContext,
  objectKey: string,
  options?: {
    oldEncryptionKey?: string;
    preserveCurrentS3Config?: boolean;
  },
): Promise<BackupRestoreResult> {
  const settings = getActiveS3Settings(context.db, context.bootstrap);
  const storage = createBackupStorage(settings);
  const archiveBuffer = await storage.getBackupObject(objectKey);
  return restoreFromBackupArchive(context, archiveBuffer, {
    trigger: "restore_s3",
    sourceLabel: objectKey,
    oldEncryptionKey: options?.oldEncryptionKey,
    preserveCurrentS3Config: options?.preserveCurrentS3Config,
  });
}

export function isBackupOperationInFlight(): boolean {
  return backupOperationInFlight;
}
