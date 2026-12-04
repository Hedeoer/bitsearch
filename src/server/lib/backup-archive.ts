import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { fingerprintSecret } from "./crypto.js";

export const BACKUP_ARCHIVE_MAGIC = Buffer.from("BSBAK1", "ascii");
const BACKUP_FORMAT_VERSION = 1;
const MAX_HEADER_BYTES = 64 * 1024;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const HKDF_SALT = Buffer.from("bitsearch-backup-salt-v1", "utf8");
const HKDF_INFO = Buffer.from("bitsearch-s3-backup-v1", "utf8");

export type BackupArchiveErrorCode =
  | "invalid_backup_format"
  | "invalid_backup_encryption_key"
  | "corrupted_backup_checksum";

export class BackupArchiveError extends Error {
  readonly code: BackupArchiveErrorCode;

  constructor(code: BackupArchiveErrorCode, message: string) {
    super(message);
    this.name = "BackupArchiveError";
    this.code = code;
  }
}

export interface BackupArchiveHeader {
  formatVersion: 1;
  createdAt: string;
  appVersion: string;
  compression: "gzip";
  cipher: "aes-256-gcm";
  kdf: "hkdf-sha256";
  keyFingerprint: string;
  uncompressedBytes: number;
  sha256: string;
}

export interface DecodedBackupArchive {
  header: BackupArchiveHeader;
  sqliteBuffer: Buffer;
}

function deriveBackupKey(encryptionKey: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(encryptionKey, "utf8"), HKDF_SALT, HKDF_INFO, 32),
  );
}

function parseEnvelope(archive: Buffer): {
  header: BackupArchiveHeader;
  aad: Buffer;
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
} {
  const minPrefixBytes = BACKUP_ARCHIVE_MAGIC.length + 4;
  if (archive.length < minPrefixBytes + IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new BackupArchiveError("invalid_backup_format", "Backup file is too small or truncated.");
  }
  if (!archive.subarray(0, BACKUP_ARCHIVE_MAGIC.length).equals(BACKUP_ARCHIVE_MAGIC)) {
    throw new BackupArchiveError("invalid_backup_format", "Unrecognized backup archive header.");
  }

  const headerLength = archive.readUInt32BE(BACKUP_ARCHIVE_MAGIC.length);
  if (headerLength === 0 || headerLength > MAX_HEADER_BYTES) {
    throw new BackupArchiveError("invalid_backup_format", "Invalid backup archive metadata size.");
  }

  const headerStart = minPrefixBytes;
  const headerEnd = headerStart + headerLength;
  const bodyMinEnd = headerEnd + IV_LENGTH + AUTH_TAG_LENGTH;
  if (archive.length < bodyMinEnd) {
    throw new BackupArchiveError("invalid_backup_format", "Backup archive payload is truncated.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(archive.subarray(headerStart, headerEnd).toString("utf8"));
  } catch {
    throw new BackupArchiveError("invalid_backup_format", "Backup archive metadata is malformed JSON.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new BackupArchiveError("invalid_backup_format", "Backup archive metadata is invalid.");
  }

  const record = parsed as Partial<BackupArchiveHeader>;
  if (
    record.formatVersion !== BACKUP_FORMAT_VERSION
    || record.compression !== "gzip"
    || record.cipher !== "aes-256-gcm"
    || record.kdf !== "hkdf-sha256"
    || typeof record.createdAt !== "string"
    || typeof record.appVersion !== "string"
    || typeof record.keyFingerprint !== "string"
    || typeof record.uncompressedBytes !== "number"
    || !Number.isInteger(record.uncompressedBytes)
    || record.uncompressedBytes < 0
    || typeof record.sha256 !== "string"
    || !/^[0-9a-f]{64}$/i.test(record.sha256)
  ) {
    throw new BackupArchiveError("invalid_backup_format", "Unsupported or incomplete backup archive metadata.");
  }

  const aad = archive.subarray(0, headerEnd);
  const iv = archive.subarray(headerEnd, headerEnd + IV_LENGTH);
  const authTag = archive.subarray(headerEnd + IV_LENGTH, headerEnd + IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = archive.subarray(headerEnd + IV_LENGTH + AUTH_TAG_LENGTH);

  return {
    header: record as BackupArchiveHeader,
    aad,
    iv,
    authTag,
    ciphertext,
  };
}

export function inspectBackupArchive(archive: Buffer): BackupArchiveHeader {
  return parseEnvelope(archive).header;
}

export function encodeBackupArchive(
  sqliteBuffer: Buffer,
  encryptionKey: string,
  meta?: {
    createdAt?: string;
    appVersion?: string;
  },
): Buffer {
  const sha256 = createHash("sha256").update(sqliteBuffer).digest("hex");
  const compressed = gzipSync(sqliteBuffer, { level: 6 });

  const header: BackupArchiveHeader = {
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: meta?.createdAt ?? new Date().toISOString(),
    appVersion: meta?.appVersion ?? "0.1.0",
    compression: "gzip",
    cipher: "aes-256-gcm",
    kdf: "hkdf-sha256",
    keyFingerprint: fingerprintSecret(encryptionKey),
    uncompressedBytes: sqliteBuffer.length,
    sha256,
  };

  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const lengthPrefix = Buffer.alloc(4);
  lengthPrefix.writeUInt32BE(headerBytes.length, 0);
  const aad = Buffer.concat([BACKUP_ARCHIVE_MAGIC, lengthPrefix, headerBytes]);

  const iv = randomBytes(IV_LENGTH);
  const key = deriveBackupKey(encryptionKey);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([aad, iv, authTag, ciphertext]);
}

export function decodeBackupArchive(
  archive: Buffer,
  encryptionKey: string,
): DecodedBackupArchive {
  const { header, aad, iv, authTag, ciphertext } = parseEnvelope(archive);
  const key = deriveBackupKey(encryptionKey);

  let compressed: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupArchiveError(
      "invalid_backup_encryption_key",
      "Failed to decrypt backup archive. Check that APP_ENCRYPTION_KEY (or the supplied original key) matches the backup.",
    );
  }

  let sqliteBuffer: Buffer;
  try {
    sqliteBuffer = gunzipSync(compressed);
  } catch {
    throw new BackupArchiveError(
      "corrupted_backup_checksum",
      "Backup payload failed decompression and appears corrupted.",
    );
  }

  const actualSha256 = createHash("sha256").update(sqliteBuffer).digest("hex");
  if (actualSha256 !== header.sha256.toLowerCase() || sqliteBuffer.length !== header.uncompressedBytes) {
    throw new BackupArchiveError(
      "corrupted_backup_checksum",
      "Backup checksum verification failed.",
    );
  }

  return { header, sqliteBuffer };
}
