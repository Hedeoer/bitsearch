import path from "node:path";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { BackupSnapshotRecord } from "../../shared/contracts.js";
import { AppHttpError } from "../lib/http.js";
import { normalizeBackupPrefix } from "../repos/backup-repo.js";

export const BACKUP_FILE_EXTENSION = ".bsbak";
const BACKUP_CONTENT_TYPE = "application/octet-stream";

export interface S3StorageSettings {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface BackupObjectStorage {
  testConnection(): Promise<{ snapshotCount: number }>;
  putBackupObject(key: string, body: Buffer): Promise<BackupSnapshotRecord>;
  listBackupObjects(): Promise<BackupSnapshotRecord[]>;
  getBackupObject(key: string): Promise<Buffer>;
  deleteBackupObject(key: string): Promise<void>;
}

export type BackupStorageFactory = (settings: S3StorageSettings) => BackupObjectStorage;

let customStorageFactoryForTests: BackupStorageFactory | null = null;

export function setBackupStorageFactoryForTests(
  factory: BackupStorageFactory | null,
): void {
  customStorageFactoryForTests = factory;
}

export function assertBackupKeyWithinPrefix(key: string, prefix: string): string {
  const normalizedKey = key.trim();
  const normalizedPrefix = normalizeBackupPrefix(prefix);
  if (
    !normalizedKey
    || normalizedKey.startsWith("/")
    || normalizedKey.includes("..")
    || !normalizedKey.endsWith(BACKUP_FILE_EXTENSION)
    || (normalizedPrefix && !normalizedKey.startsWith(normalizedPrefix))
  ) {
    throw new AppHttpError(400, "invalid_backup_object_key");
  }
  return normalizedKey;
}

async function readS3BodyAsBuffer(body: unknown): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === "function") {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  if (typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Unsupported S3 response body stream");
}

function createAwsS3BackupStorage(settings: S3StorageSettings): BackupObjectStorage {
  const prefix = normalizeBackupPrefix(settings.prefix);
  const client = new S3Client({
    region: settings.region || "us-east-1",
    endpoint: settings.endpoint || undefined,
    forcePathStyle: settings.forcePathStyle,
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  async function listBackupObjects(): Promise<BackupSnapshotRecord[]> {
    const snapshots: BackupSnapshotRecord[] = [];
    let continuationToken: string | undefined;

    do {
      const response = await client.send(
        new ListObjectsV2Command({
          Bucket: settings.bucket,
          Prefix: prefix || undefined,
          ContinuationToken: continuationToken,
        }),
      );

      for (const item of response.Contents ?? []) {
        const key = item.Key ?? "";
        if (!key || !key.endsWith(BACKUP_FILE_EXTENSION)) {
          continue;
        }
        snapshots.push({
          key,
          fileName: path.posix.basename(key),
          sizeBytes: Number(item.Size ?? 0),
          lastModified: (item.LastModified ?? new Date(0)).toISOString(),
          etag: item.ETag ? item.ETag.replace(/^"|"$/g, "") : null,
        });
      }

      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);

    snapshots.sort((left, right) => {
      const timeDiff = Date.parse(right.lastModified) - Date.parse(left.lastModified);
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return right.key.localeCompare(left.key);
    });

    return snapshots;
  }

  return {
    async testConnection() {
      await client.send(new HeadBucketCommand({ Bucket: settings.bucket }));
      const snapshots = await listBackupObjects();
      return { snapshotCount: snapshots.length };
    },
    async putBackupObject(key, body) {
      const safeKey = assertBackupKeyWithinPrefix(key, prefix);
      const response = await client.send(
        new PutObjectCommand({
          Bucket: settings.bucket,
          Key: safeKey,
          Body: body,
          ContentType: BACKUP_CONTENT_TYPE,
        }),
      );
      return {
        key: safeKey,
        fileName: path.posix.basename(safeKey),
        sizeBytes: body.length,
        lastModified: new Date().toISOString(),
        etag: response.ETag ? response.ETag.replace(/^"|"$/g, "") : null,
      };
    },
    listBackupObjects,
    async getBackupObject(key) {
      const safeKey = assertBackupKeyWithinPrefix(key, prefix);
      const response = await client.send(
        new GetObjectCommand({
          Bucket: settings.bucket,
          Key: safeKey,
        }),
      );
      return readS3BodyAsBuffer(response.Body);
    },
    async deleteBackupObject(key) {
      const safeKey = assertBackupKeyWithinPrefix(key, prefix);
      await client.send(
        new DeleteObjectCommand({
          Bucket: settings.bucket,
          Key: safeKey,
        }),
      );
    },
  };
}

export function createBackupStorage(settings: S3StorageSettings): BackupObjectStorage {
  if (customStorageFactoryForTests) {
    return customStorageFactoryForTests(settings);
  }
  return createAwsS3BackupStorage(settings);
}
