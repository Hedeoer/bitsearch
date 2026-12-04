import assert from "node:assert/strict";
import test from "node:test";
import {
  BackupArchiveError,
  decodeBackupArchive,
  encodeBackupArchive,
  inspectBackupArchive,
} from "../src/server/lib/backup-archive.js";
import {
  getNextCronRun,
  inferSchedulePreset,
  parseCronExpression,
  resolveCronExpression,
} from "../src/server/lib/cron.js";

test("backup archive encodes, inspects, and decodes cleanly with matching key", () => {
  const payload = Buffer.from("SQLite format 3\0" + "test-row-".repeat(200), "utf8");
  const key = "a".repeat(64);
  const archive = encodeBackupArchive(payload, key, {
    createdAt: "2026-08-01T03:00:00.000Z",
    appVersion: "0.1.0",
  });

  const header = inspectBackupArchive(archive);
  assert.equal(header.formatVersion, 1);
  assert.equal(header.createdAt, "2026-08-01T03:00:00.000Z");
  assert.equal(header.uncompressedBytes, payload.length);
  assert.equal(header.compression, "gzip");
  assert.equal(header.cipher, "aes-256-gcm");

  const decoded = decodeBackupArchive(archive, key);
  assert.deepEqual(decoded.sqliteBuffer, payload);
  assert.deepEqual(decoded.header, header);
});

test("backup archive rejects wrong encryption key and tampered metadata/ciphertext", () => {
  const payload = Buffer.from("sensitive sqlite bytes", "utf8");
  const archive = encodeBackupArchive(payload, "correct-key-12345");

  assert.throws(
    () => decodeBackupArchive(archive, "wrong-key-99999"),
    (err: unknown) => err instanceof BackupArchiveError && err.code === "invalid_backup_encryption_key",
  );

  // Tamper with plaintext JSON header (covered by GCM AAD)
  const tamperedHeader = Buffer.from(archive);
  const jsonOffset = 10;
  const idx = tamperedHeader.indexOf("0.1.0", jsonOffset);
  assert.ok(idx > jsonOffset);
  tamperedHeader[idx] = "9".charCodeAt(0);
  assert.throws(
    () => decodeBackupArchive(tamperedHeader, "correct-key-12345"),
    (err: unknown) => err instanceof BackupArchiveError && err.code === "invalid_backup_encryption_key",
  );

  // Invalid magic header
  assert.throws(
    () => inspectBackupArchive(Buffer.from("NOT_A_BACKUP_FILE_AT_ALL_000000000000000")),
    (err: unknown) => err instanceof BackupArchiveError && err.code === "invalid_backup_format",
  );
});

test("cron parser resolves presets, validates expressions, and computes upcoming runs", () => {
  assert.equal(resolveCronExpression("every_6h"), "0 */6 * * *");
  assert.equal(resolveCronExpression("every_12h"), "0 */12 * * *");
  assert.equal(resolveCronExpression("daily_0300"), "0 3 * * *");
  assert.equal(inferSchedulePreset("0 3 * * *"), "daily_0300");
  assert.equal(inferSchedulePreset("15 4 * * 1-5"), "custom");

  const parsed = parseCronExpression("0,30 2-4 * * 7");
  assert.deepEqual([...parsed.minute.values], [0, 30]);
  assert.deepEqual([...parsed.hour.values], [2, 3, 4]);
  assert.deepEqual([...parsed.dayOfWeek.values], [0]);

  const base = new Date(2026, 5, 10, 2, 45, 30, 0); // local 2026-06-10 02:45:30
  const nextDaily = getNextCronRun("0 3 * * *", base);
  assert.equal(nextDaily.getFullYear(), 2026);
  assert.equal(nextDaily.getMonth(), 5);
  assert.equal(nextDaily.getDate(), 10);
  assert.equal(nextDaily.getHours(), 3);
  assert.equal(nextDaily.getMinutes(), 0);

  const afterDaily = new Date(2026, 5, 10, 3, 0, 0, 0);
  const nextDay = getNextCronRun("0 3 * * *", afterDaily);
  assert.equal(nextDay.getDate(), 11);
  assert.equal(nextDay.getHours(), 3);
  assert.equal(nextDay.getMinutes(), 0);

  assert.throws(() => parseCronExpression("0 3 * *"));
  assert.throws(() => parseCronExpression("60 3 * * *"));
  assert.throws(() => parseCronExpression("0 24 * * *"));
  assert.throws(() => parseCronExpression("0 */0 * * *"));
});
