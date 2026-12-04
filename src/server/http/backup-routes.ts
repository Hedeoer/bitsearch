import express, { type Router } from "express";
import { z } from "zod";
import {
  BACKUP_SCHEDULE_PRESETS,
  type BackupConnectionTestPayload,
  type UpdateBackupConfigPayload,
} from "../../shared/contracts.js";
import type { AppContext } from "../app-context.js";
import {
  getEffectiveAllowPrivateHttp,
  getEffectiveBackupMaxUploadMb,
} from "../bootstrap.js";
import { parseCronExpression, resolveCronExpression } from "../lib/cron.js";
import { AppHttpError } from "../lib/http.js";
import {
  getBackupConfigRecord,
  getResolvedBackupConfig,
  listBackupRuns,
  normalizeBackupPrefix,
  saveBackupConfig,
} from "../repos/backup-repo.js";
import {
  createEncryptedDatabaseSnapshot,
  deleteRemoteBackupSnapshot,
  downloadRemoteBackupSnapshot,
  listRemoteBackupSnapshots,
  restoreFromBackupArchive,
  restoreFromRemoteS3Snapshot,
  runBackupToS3,
  testBackupConnection,
} from "../services/backup-service.js";
import { parseLimit } from "./admin-route-utils.js";
import { isPrivateOrLanHostname } from "./origin-utils.js";

const MAX_RETENTION_COUNT = 3650;
const MAX_FIELD_LENGTH = 512;

const backupConfigSchema = z.object({
  enabled: z.boolean(),
  endpoint: z.string().trim().max(MAX_FIELD_LENGTH),
  region: z.string().trim().min(1).max(120),
  bucket: z.string().trim().max(255),
  prefix: z.string().trim().max(255),
  accessKeyId: z.string().trim().max(MAX_FIELD_LENGTH),
  secretAccessKey: z.string().max(MAX_FIELD_LENGTH).optional(),
  forcePathStyle: z.boolean(),
  schedulePreset: z.enum(BACKUP_SCHEDULE_PRESETS),
  cronExpression: z.string().trim().max(120),
  retentionCount: z.coerce.number().int().min(1).max(MAX_RETENTION_COUNT),
});

const backupTestSchema = z.object({
  endpoint: z.string().trim().max(MAX_FIELD_LENGTH),
  region: z.string().trim().min(1).max(120),
  bucket: z.string().trim().min(1).max(255),
  prefix: z.string().trim().max(255),
  accessKeyId: z.string().trim().min(1).max(MAX_FIELD_LENGTH),
  secretAccessKey: z.string().max(MAX_FIELD_LENGTH).optional(),
  useSavedSecret: z.boolean(),
  forcePathStyle: z.boolean(),
});

const backupRestoreS3Schema = z.object({
  key: z.string().trim().min(1).max(1024),
  oldEncryptionKey: z.string().max(1024).optional(),
  preserveCurrentS3Config: z.boolean().optional(),
});

const backupDeleteSnapshotSchema = z.object({
  key: z.string().trim().min(1).max(1024),
});

export function normalizeBackupS3Endpoint(
  value: string,
  allowPrivateHttp: boolean,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppHttpError(400, "invalid_backup_s3_endpoint");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AppHttpError(400, "invalid_backup_s3_endpoint");
  }
  if (parsed.protocol === "http:" && (!allowPrivateHttp || !isPrivateOrLanHostname(parsed.hostname))) {
    throw new AppHttpError(400, "invalid_backup_s3_endpoint");
  }
  if (parsed.username || parsed.password || !parsed.hostname || parsed.search || parsed.hash) {
    throw new AppHttpError(400, "invalid_backup_s3_endpoint");
  }
  return parsed.toString().replace(/\/$/, "");
}

function parseSchema<T>(schema: z.ZodType<T>, raw: unknown, errorCode: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AppHttpError(400, errorCode);
  }
  return result.data;
}

export function parseBackupConfigPayload(
  raw: unknown,
  allowPrivateHttp: boolean,
  hasExistingSecret: boolean,
): UpdateBackupConfigPayload {
  const parsed = parseSchema(backupConfigSchema, raw, "invalid_backup_config");
  const endpoint = normalizeBackupS3Endpoint(parsed.endpoint, allowPrivateHttp);
  const cronExpression = resolveCronExpression(parsed.schedulePreset, parsed.cronExpression);
  try {
    parseCronExpression(cronExpression);
  } catch {
    throw new AppHttpError(400, "invalid_backup_cron");
  }

  const secret = parsed.secretAccessKey?.trim();
  if (parsed.enabled) {
    if (!parsed.bucket || !parsed.accessKeyId || (!secret && !hasExistingSecret)) {
      throw new AppHttpError(400, "backup_s3_incomplete_when_enabled");
    }
  }

  return {
    ...parsed,
    endpoint,
    prefix: normalizeBackupPrefix(parsed.prefix),
    secretAccessKey: secret || undefined,
    cronExpression,
  };
}

export function parseBackupTestPayload(
  raw: unknown,
  allowPrivateHttp: boolean,
): BackupConnectionTestPayload {
  const parsed = parseSchema(backupTestSchema, raw, "invalid_backup_test_payload");
  return {
    ...parsed,
    endpoint: normalizeBackupS3Endpoint(parsed.endpoint, allowPrivateHttp),
    prefix: normalizeBackupPrefix(parsed.prefix),
    secretAccessKey: parsed.secretAccessKey?.trim() || undefined,
  };
}

function sanitizeDownloadFilename(fileName: string): string {
  return fileName.replace(/[^a-zA-Z0-9._-]/g, "_") || "bitsearch-backup.bsbak";
}

function decodeHeaderFilename(rawHeader: string | undefined): string {
  const trimmed = rawHeader?.trim();
  if (!trimmed) {
    return "uploaded-backup.bsbak";
  }
  try {
    return sanitizeDownloadFilename(decodeURIComponent(trimmed));
  } catch {
    return sanitizeDownloadFilename(trimmed);
  }
}

function handleBackupUpstreamError(
  error: unknown,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (error instanceof AppHttpError) {
    next(error);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  res.status(502).json({
    message: message || "backup_s3_request_failed",
  });
}
export function registerBackupRoutes(router: Router, context: AppContext): void {
  const allowPrivateHttp = getEffectiveAllowPrivateHttp(context.bootstrap);
  const maxUploadBytes = getEffectiveBackupMaxUploadMb(context.bootstrap) * 1024 * 1024;
  const rawUploadParser = express.raw({
    type: ["application/octet-stream", "application/x-bitsearch-backup"],
    limit: maxUploadBytes,
  });

  router.get("/backup/config", (_req, res) => {
    res.json(getBackupConfigRecord(context.db, context.bootstrap));
  });

  router.put("/backup/config", (req, res) => {
    const existing = getResolvedBackupConfig(context.db, context.bootstrap);
    const payload = parseBackupConfigPayload(
      req.body ?? {},
      allowPrivateHttp,
      Boolean(existing.secretAccessKey),
    );
    const updated = saveBackupConfig(context.db, context.bootstrap, payload);
    context.backupScheduler?.reload();
    res.json(updated);
  });

  router.post("/backup/test", (req, res, next) => {
    const payload = parseBackupTestPayload(req.body ?? {}, allowPrivateHttp);
    testBackupConnection(context, payload)
      .then((result) => {
        res.json(result);
      })
      .catch(next);
  });

  router.post("/backup/run", (_req, res, next) => {
    runBackupToS3(context, "manual")
      .then((result) => {
        res.json(result);
      })
      .catch(next);
  });

  router.get("/backup/download", (_req, res) => {
    const { archive, fileName } = createEncryptedDatabaseSnapshot(
      context.db,
      context.bootstrap.databasePath,
      context.bootstrap.encryptionKey,
    );
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${sanitizeDownloadFilename(fileName)}"`,
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(archive);
  });

  router.get("/backup/snapshots", (_req, res, next) => {
    listRemoteBackupSnapshots(context)
      .then((snapshots) => {
        res.json({ snapshots });
      })
      .catch((error) => handleBackupUpstreamError(error, res, next));
  });

  router.get("/backup/snapshots/download", (req, res, next) => {
    const key = String(req.query.key ?? "").trim();
    if (!key) {
      throw new AppHttpError(400, "invalid_backup_object_key");
    }
    downloadRemoteBackupSnapshot(context, key)
      .then(({ fileName, buffer }) => {
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${sanitizeDownloadFilename(fileName)}"`,
        );
        res.setHeader("Cache-Control", "no-store");
        res.send(buffer);
      })
      .catch((error) => handleBackupUpstreamError(error, res, next));
  });

  router.delete("/backup/snapshots", (req, res, next) => {
    const payload = parseSchema(backupDeleteSnapshotSchema, req.body ?? {}, "invalid_backup_object_key");
    deleteRemoteBackupSnapshot(context, payload.key)
      .then(() => {
        res.json({ deleted: true, key: payload.key });
      })
      .catch((error) => handleBackupUpstreamError(error, res, next));
  });

  router.post("/backup/restore/s3", (req, res, next) => {
    const payload = parseSchema(backupRestoreS3Schema, req.body ?? {}, "invalid_backup_restore_payload");
    restoreFromRemoteS3Snapshot(context, payload.key, {
      oldEncryptionKey: payload.oldEncryptionKey,
      preserveCurrentS3Config: payload.preserveCurrentS3Config,
    })
      .then((result) => {
        res.json(result);
      })
      .catch((error) => handleBackupUpstreamError(error, res, next));
  });

  router.post("/backup/restore/upload", rawUploadParser, (req, res, next) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new AppHttpError(400, "invalid_backup_format");
    }
    const safeFileName = decodeHeaderFilename(req.header("x-backup-filename"));
    const oldEncryptionKey = req.header("x-backup-old-encryption-key")?.trim() || undefined;
    const preserveHeader = req.header("x-backup-preserve-s3-config")?.trim().toLowerCase();
    const preserveCurrentS3Config = preserveHeader === "false" ? false : true;

    restoreFromBackupArchive(context, body, {
      trigger: "restore_upload",
      sourceLabel: safeFileName,
      oldEncryptionKey,
      preserveCurrentS3Config,
    })
      .then((result) => {
        res.json(result);
      })
      .catch(next);
  });

  router.get("/backup/runs", (req, res) => {
    res.json({
      runs: listBackupRuns(context.db, parseLimit(req.query.limit, 30, 100)),
    });
  });
}
