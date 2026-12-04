import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { persistRuntimeSecrets } from "../src/server/lib/runtime-secrets.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";
import test from "node:test";
import type {
  BackupConfigRecord,
  BackupRestoreResult,
  BackupRunResult,
  BackupSnapshotRecord,
  DashboardSummary,
} from "../src/shared/contracts.js";
import { createApp } from "../src/server/app.js";
import type { AppContext } from "../src/server/app-context.js";
import type { BackupEnvDefaults, BootstrapConfig } from "../src/server/bootstrap.js";
import { createDatabase } from "../src/server/db/database.js";
import { createAdminSessionStore } from "../src/server/lib/admin-session.js";
import { resolveRuntimeSecrets } from "../src/server/lib/runtime-secrets.js";
import {
  getProviderApiKey,
  importKeys,
  listProviderKeys,
  saveProviderConfig,
} from "../src/server/repos/provider-repo.js";
import {
  getEffectiveMcpBearerToken,
  getSystemSettings,
  saveMcpBearerToken,
  saveSystemSettings,
} from "../src/server/repos/settings-repo.js";
import {
  assertBackupKeyWithinPrefix,
  setBackupStorageFactoryForTests,
  type BackupObjectStorage,
  type S3StorageSettings,
} from "../src/server/services/backup-s3-client.js";
import { runBackupToS3 } from "../src/server/services/backup-service.js";

class InMemoryS3Bucket {
  readonly objects = new Map<string, { body: Buffer; lastModified: string }>();
  failNextPuts = 0;
  clockMs = Date.parse("2026-08-01T00:00:00.000Z");

  createStorage(settings: S3StorageSettings): BackupObjectStorage {
    const prefix = settings.prefix;
    return {
      testConnection: async () => {
        const list = await this.list(prefix);
        return { snapshotCount: list.length };
      },
      putBackupObject: async (key, body) => {
        const safeKey = assertBackupKeyWithinPrefix(key, prefix);
        if (this.failNextPuts > 0) {
          this.failNextPuts -= 1;
          throw new Error("simulated transient S3 503");
        }
        this.clockMs += 1_000;
        const lastModified = new Date(this.clockMs).toISOString();
        this.objects.set(safeKey, { body: Buffer.from(body), lastModified });
        return {
          key: safeKey,
          fileName: path.posix.basename(safeKey),
          sizeBytes: body.length,
          lastModified,
          etag: "fake-etag",
        };
      },
      listBackupObjects: async () => this.list(prefix),
      getBackupObject: async (key) => {
        const safeKey = assertBackupKeyWithinPrefix(key, prefix);
        const entry = this.objects.get(safeKey);
        if (!entry) {
          throw new Error(`NoSuchKey: ${safeKey}`);
        }
        return Buffer.from(entry.body);
      },
      deleteBackupObject: async (key) => {
        const safeKey = assertBackupKeyWithinPrefix(key, prefix);
        this.objects.delete(safeKey);
      },
    };
  }

  private async list(prefix: string): Promise<BackupSnapshotRecord[]> {
    return [...this.objects.entries()]
      .filter(([key]) => (!prefix || key.startsWith(prefix)) && key.endsWith(".bsbak"))
      .map(([key, entry]) => ({
        key,
        fileName: path.posix.basename(key),
        sizeBytes: entry.body.length,
        lastModified: entry.lastModified,
        etag: "fake-etag",
      }))
      .sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified));
  }
}

async function createInstance(options: {
  tempRoot: string;
  encryptionKey?: string;
  adminAuthKey?: string;
  backupEnv?: BackupEnvDefaults;
}) {
  const databasePath = join(options.tempRoot, "data", "bitsearch.db");
  const runtimeSecrets = resolveRuntimeSecrets(databasePath);
  if (options.encryptionKey) {
    runtimeSecrets.values.encryptionKey = options.encryptionKey;
    runtimeSecrets.sources.encryptionKey = "env";
  }
  if (options.adminAuthKey) {
    runtimeSecrets.values.adminAuthKey = options.adminAuthKey;
    runtimeSecrets.sources.adminAuthKey = "env";
  }

  const bootstrap: BootstrapConfig = {
    port: 0,
    host: "127.0.0.1",
    databasePath,
    encryptionKey: runtimeSecrets.values.encryptionKey,
    adminAuthKey: runtimeSecrets.values.adminAuthKey,
    sessionSecret: runtimeSecrets.values.sessionSecret,
    mcpBearerToken: runtimeSecrets.values.mcpBearerToken,
    trustProxy: false,
    cookieSecure: "auto",
    allowPrivateHttp: true,
    backupEnv: options.backupEnv,
    runtimeSecrets,
  };
  const db = createDatabase(bootstrap);
  let schedulerReloads = 0;
  const context: AppContext = {
    bootstrap,
    db,
    adminSessions: createAdminSessionStore(bootstrap.sessionSecret, "auto"),
    backupScheduler: {
      reload() {
        schedulerReloads += 1;
      },
      stop() {},
    },
  };
  const app = createApp(context);
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ authKey: bootstrap.adminAuthKey }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];
  assert.ok(cookie);

  return {
    context,
    bootstrap,
    baseUrl,
    cookie,
    getSchedulerReloads: () => schedulerReloads,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      context.db.sqlite.close();
    },
  };
}

test("S3 backup config precedence, upload, retention pruning, retries, and dashboard failure alert", async (t) => {
  const bucket = new InMemoryS3Bucket();
  setBackupStorageFactoryForTests((settings) => bucket.createStorage(settings));
  t.after(() => setBackupStorageFactoryForTests(null));

  const tempRoot = mkdtempSync(join(tmpdir(), "bitsearch-backup-flow-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const inst = await createInstance({
    tempRoot,
    backupEnv: {
      enabled: true,
      endpoint: "http://192.168.2.7:9000",
      region: "us-east-1",
      bucket: "env-bucket",
      prefix: "bitsearch/env/",
      accessKeyId: "env-access",
      secretAccessKey: "env-secret-9999",
      forcePathStyle: true,
      cronExpression: "0 */6 * * *",
      retentionCount: 2,
    },
  });
  t.after(() => inst.close());

  // 1. Env defaults take effect before DB saves config
  const initialConfigRes = await fetch(`${inst.baseUrl}/api/admin/backup/config`, {
    headers: { cookie: inst.cookie },
  });
  assert.equal(initialConfigRes.status, 200);
  const initialConfig = (await initialConfigRes.json()) as BackupConfigRecord;
  assert.equal(initialConfig.source, "env");
  assert.equal(initialConfig.bucket, "env-bucket");
  assert.equal(initialConfig.hasSecretAccessKey, true);
  assert.equal(initialConfig.secretAccessKeyPreview, "********9999");

  // 2. Saving via UI switches source to database and reloads scheduler
  const saveRes = await fetch(`${inst.baseUrl}/api/admin/backup/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: inst.cookie },
    body: JSON.stringify({
      enabled: true,
      endpoint: "http://minio:9000",
      region: "auto",
      bucket: "db-bucket",
      prefix: "bitsearch/backups/",
      accessKeyId: "db-access",
      secretAccessKey: "db-secret-1234",
      forcePathStyle: true,
      schedulePreset: "daily_0300",
      cronExpression: "0 3 * * *",
      retentionCount: 2,
    }),
  });
  assert.equal(saveRes.status, 200);
  const savedConfig = (await saveRes.json()) as BackupConfigRecord;
  assert.equal(savedConfig.source, "database");
  assert.equal(savedConfig.bucket, "db-bucket");
  assert.equal(savedConfig.secretAccessKeyPreview, "********1234");
  assert.equal(inst.getSchedulerReloads(), 1);

  // 3. Test connection succeeds using saved secret
  const testRes = await fetch(`${inst.baseUrl}/api/admin/backup/test`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: inst.cookie },
    body: JSON.stringify({
      endpoint: "http://minio:9000",
      region: "auto",
      bucket: "db-bucket",
      prefix: "bitsearch/backups/",
      accessKeyId: "db-access",
      useSavedSecret: true,
      forcePathStyle: true,
    }),
  });
  assert.equal(testRes.status, 200);
  const testJson = (await testRes.json()) as { ok: boolean; snapshotCount: number };
  assert.equal(testJson.ok, true);
  assert.equal(testJson.snapshotCount, 0);

  // 4. Upload 3 manual backups with retentionCount=2 -> only 2 remain in S3
  for (let i = 0; i < 3; i += 1) {
    const runRes = await fetch(`${inst.baseUrl}/api/admin/backup/run`, {
      method: "POST",
      headers: { cookie: inst.cookie },
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as BackupRunResult;
    assert.equal(runJson.run.status, "success");
    if (i === 2) {
      assert.equal(runJson.run.prunedCount, 1);
    }
  }

  const listRes = await fetch(`${inst.baseUrl}/api/admin/backup/snapshots`, {
    headers: { cookie: inst.cookie },
  });
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as { snapshots: BackupSnapshotRecord[] };
  assert.equal(listJson.snapshots.length, 2);

  // 5. Scheduled backup retries transient failures (2 failures -> 3rd attempt succeeds)
  bucket.failNextPuts = 2;
  const retryResult = await runBackupToS3(inst.context, "scheduled", {
    retryDelaysMs: [1, 1],
  });
  assert.equal(retryResult.run.status, "success");
  assert.equal(retryResult.run.attempts, 3);

  // 6. Scheduled backup exhausting retries surfaces failure alert on /dashboard
  bucket.failNextPuts = 5;
  const failedResult = await runBackupToS3(inst.context, "scheduled", {
    retryDelaysMs: [1, 1],
  });
  assert.equal(failedResult.run.status, "failed");
  assert.equal(failedResult.run.attempts, 3);

  const dashRes = await fetch(`${inst.baseUrl}/api/admin/dashboard`, {
    headers: { cookie: inst.cookie },
  });
  assert.equal(dashRes.status, 200);
  const dash = (await dashRes.json()) as DashboardSummary;
  assert.equal(dash.backupAlert?.enabled, true);
  assert.equal(dash.backupAlert?.lastScheduledStatus, "failed");
  assert.match(dash.backupAlert?.lastScheduledError ?? "", /simulated transient S3 503/);
  assert.ok(dash.backupAlert?.lastSuccessAt);
});

test("disaster recovery hot-restore works both with same key (S3) and cross-key re-encryption (upload)", async (t) => {
  const bucket = new InMemoryS3Bucket();
  setBackupStorageFactoryForTests((settings) => bucket.createStorage(settings));
  t.after(() => setBackupStorageFactoryForTests(null));

  const tempRootA = mkdtempSync(join(tmpdir(), "bitsearch-dr-host-a-"));
  const tempRootB = mkdtempSync(join(tmpdir(), "bitsearch-dr-host-b-"));
  t.after(() => {
    rmSync(tempRootA, { recursive: true, force: true });
    rmSync(tempRootB, { recursive: true, force: true });
  });

  const hostA = await createInstance({
    tempRoot: tempRootA,
    encryptionKey: "11".repeat(32),
    adminAuthKey: "bsa_host_a_admin_key",
  });
  t.after(() => hostA.close());

  // Seed Host A with providers, Tavily + Firecrawl key pools, MCP token, and custom settings
  saveProviderConfig(hostA.context.db, "search_engine", {
    enabled: true,
    baseUrl: "http://192.168.2.7:8090/v1",
    apiFormat: "openai_responses",
    timeoutMs: 45_000,
    apiKey: "sk-search-engine-secret-A",
    encryptionKey: hostA.bootstrap.encryptionKey,
  });
  saveProviderConfig(hostA.context.db, "tavily", {
    enabled: true,
    baseUrl: "https://api.tavily.com",
    apiFormat: null,
    timeoutMs: 30_000,
    encryptionKey: hostA.bootstrap.encryptionKey,
  });
  importKeys(
    hostA.context.db,
    "tavily",
    ["tvly-key-alpha-111", "tvly-key-beta-222"],
    ["prod"],
    hostA.bootstrap.encryptionKey,
  );
  importKeys(
    hostA.context.db,
    "firecrawl",
    ["fc-key-gamma-333"],
    ["crawl"],
    hostA.bootstrap.encryptionKey,
  );
  saveMcpBearerToken(hostA.context.db, "bsm_preserved_mcp_token_from_a");
  saveSystemSettings(hostA.context.db, { defaultSearchModel: "gemini-4-neon" });

  // Configure S3 on Host A and upload backup
  const cfgARes = await fetch(`${hostA.baseUrl}/api/admin/backup/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: hostA.cookie },
    body: JSON.stringify({
      enabled: true,
      endpoint: "http://192.168.2.7:9000",
      region: "us-east-1",
      bucket: "dr-bucket",
      prefix: "bitsearch/backups/",
      accessKeyId: "host-a-s3-key",
      secretAccessKey: "host-a-s3-secret",
      forcePathStyle: true,
      schedulePreset: "daily_0300",
      cronExpression: "0 3 * * *",
      retentionCount: 10,
    }),
  });
  assert.equal(cfgARes.status, 200);

  const runARes = await fetch(`${hostA.baseUrl}/api/admin/backup/run`, {
    method: "POST",
    headers: { cookie: hostA.cookie },
  });
  assert.equal(runARes.status, 200);
  const runA = (await runARes.json()) as BackupRunResult;
  assert.ok(runA.snapshot?.key);

  // Also download local .bsbak archive from Host A
  const downloadRes = await fetch(`${hostA.baseUrl}/api/admin/backup/download`, {
    headers: { cookie: hostA.cookie },
  });
  assert.equal(downloadRes.status, 200);
  const localArchive = Buffer.from(await downloadRes.arrayBuffer());

  // Spin up brand new Host B with DIFFERENT encryptionKey and DIFFERENT adminAuthKey
  const hostB = await createInstance({
    tempRoot: tempRootB,
    encryptionKey: "22".repeat(32),
    adminAuthKey: "bsa_host_b_admin_key",
  });
  t.after(() => hostB.close());

  // Configure Host B with its own new S3 credentials
  const cfgBRes = await fetch(`${hostB.baseUrl}/api/admin/backup/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: hostB.cookie },
    body: JSON.stringify({
      enabled: true,
      endpoint: "http://192.168.2.99:9000",
      region: "us-east-1",
      bucket: "dr-bucket",
      prefix: "bitsearch/backups/",
      accessKeyId: "host-b-new-s3-key",
      secretAccessKey: "host-b-new-s3-secret",
      forcePathStyle: true,
      schedulePreset: "every_6h",
      cronExpression: "0 */6 * * *",
      retentionCount: 30,
    }),
  });
  assert.equal(cfgBRes.status, 200);

  // Attempt upload restore WITHOUT oldEncryptionKey -> fails cleanly and leaves Host B untouched
  const wrongKeyRes = await fetch(`${hostB.baseUrl}/api/admin/backup/restore/upload`, {
    method: "POST",
    headers: {
      cookie: hostB.cookie,
      "content-type": "application/octet-stream",
      "x-backup-filename": "host-a.bsbak",
    },
    body: localArchive,
  });
  assert.equal(wrongKeyRes.status, 400);
  const wrongKeyBody = (await wrongKeyRes.json()) as { error: string };
  assert.equal(wrongKeyBody.error, "invalid_backup_encryption_key");
  assert.equal(listProviderKeys(hostB.context.db, "tavily").length, 0);

  // Upload restore WITH Host A's oldEncryptionKey -> succeeds & re-encrypts for Host B!
  const uploadRestoreRes = await fetch(`${hostB.baseUrl}/api/admin/backup/restore/upload`, {
    method: "POST",
    headers: {
      cookie: hostB.cookie,
      "content-type": "application/octet-stream",
      "x-backup-filename": "host-a.bsbak",
      "x-backup-old-encryption-key": hostA.bootstrap.encryptionKey,
      "x-backup-preserve-s3-config": "true",
    },
    body: localArchive,
  });
  assert.equal(uploadRestoreRes.status, 200);
  const restored = (await uploadRestoreRes.json()) as BackupRestoreResult;
  assert.equal(restored.reencrypted, true);
  assert.equal(restored.preservedCurrentS3Config, true);
  assert.equal(restored.restoredStats.providerKeys, 3);
  assert.ok(restored.preRestoreSnapshotPath);

  // Verify Host B decrypted all re-encrypted provider secrets using Host B's OWN key!
  assert.equal(
    getProviderApiKey(hostB.context.db, "search_engine", hostB.bootstrap.encryptionKey),
    "sk-search-engine-secret-A",
  );
  assert.equal(listProviderKeys(hostB.context.db, "tavily").length, 2);
  assert.equal(listProviderKeys(hostB.context.db, "firecrawl").length, 1);
  assert.equal(getSystemSettings(hostB.context.db).defaultSearchModel, "gemini-4-neon");
  assert.equal(
    getEffectiveMcpBearerToken(hostB.context.db, hostB.bootstrap.mcpBearerToken),
    "bsm_preserved_mcp_token_from_a",
  );

  // Verify Host B's adminAuthKey was NOT overwritten
  assert.equal(hostB.bootstrap.adminAuthKey, "bsa_host_b_admin_key");

  // Verify Host B's S3 config was preserved (not clobbered by Host A's S3 config)
  const postCfgBRes = await fetch(`${hostB.baseUrl}/api/admin/backup/config`, {
    headers: { cookie: hostB.cookie },
  });
  const postCfgB = (await postCfgBRes.json()) as BackupConfigRecord;
  assert.equal(postCfgB.endpoint, "http://192.168.2.99:9000");
  assert.equal(postCfgB.accessKeyId, "host-b-new-s3-key");

  // Verify pre-restore safety snapshot file was created in data dir
  const dataFiles = readdirSync(join(tempRootB, "data"));
  assert.ok(dataFiles.some((name) => name.startsWith("bitsearch.db.pre-restore-") && name.endsWith(".bak")));

  // Also test restoring directly from S3 on Host A (same encryption key)
  saveSystemSettings(hostA.context.db, { defaultSearchModel: "mutated-model" });
  const s3RestoreRes = await fetch(`${hostA.baseUrl}/api/admin/backup/restore/s3`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: hostA.cookie },
    body: JSON.stringify({ key: runA.snapshot.key }),
  });
  assert.equal(s3RestoreRes.status, 200);
  const s3Restored = (await s3RestoreRes.json()) as BackupRestoreResult;
  assert.equal(s3Restored.reencrypted, false);
  assert.equal(getSystemSettings(hostA.context.db).defaultSearchModel, "gemini-4-neon");

  // Prefix isolation guard: deleting a key outside prefix fails with 400
  const badDeleteRes = await fetch(`${hostA.baseUrl}/api/admin/backup/snapshots`, {
    method: "DELETE",
    headers: { "content-type": "application/json", cookie: hostA.cookie },
    body: JSON.stringify({ key: "other-prefix/secret.bsbak" }),
  });
  assert.equal(badDeleteRes.status, 400);
});

test("CLI backup:restore supports --dry-run and offline --file restore with cross-key re-encryption", async (t) => {
  const tempRootA = mkdtempSync(join(tmpdir(), "bitsearch-cli-src-"));
  const tempRootB = mkdtempSync(join(tmpdir(), "bitsearch-cli-dst-"));
  t.after(() => {
    rmSync(tempRootA, { recursive: true, force: true });
    rmSync(tempRootB, { recursive: true, force: true });
  });

  const hostA = await createInstance({
    tempRoot: tempRootA,
    encryptionKey: "aa".repeat(32),
  });
  t.after(() => hostA.close());

  importKeys(
    hostA.context.db,
    "tavily",
    ["tvly-cli-restore-key-1"],
    ["cli"],
    hostA.bootstrap.encryptionKey,
  );
  saveSystemSettings(hostA.context.db, { defaultSearchModel: "cli-restored-model" });

  const downloadRes = await fetch(`${hostA.baseUrl}/api/admin/backup/download`, {
    headers: { cookie: hostA.cookie },
  });
  assert.equal(downloadRes.status, 200);
  const archivePath = join(tempRootB, "backup.bsbak");
  writeFileSync(archivePath, Buffer.from(await downloadRes.arrayBuffer()));

  const dstDbPath = join(tempRootB, "data", "bitsearch.db");
  const dstKey = "bb".repeat(32);
  const cliEnv = {
    ...process.env,
    DATABASE_PATH: dstDbPath,
    APP_ENCRYPTION_KEY: dstKey,
  };

  // Dry-run validates and detects re-encryption without restoring data
  const dryRunOut = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/server/cli/restore-backup.ts",
      "--file",
      archivePath,
      "--old-encryption-key",
      hostA.bootstrap.encryptionKey,
      "--dry-run",
    ],
    { env: cliEnv, encoding: "utf8" },
  );
  const dryRunJson = JSON.parse(dryRunOut) as { dryRun: boolean; keyMatched: boolean; wouldReencrypt: boolean };
  assert.equal(dryRunJson.dryRun, true);
  assert.equal(dryRunJson.keyMatched, true);
  assert.equal(dryRunJson.wouldReencrypt, true);

  // Real offline CLI restore
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/server/cli/restore-backup.ts",
      "--file",
      archivePath,
      "--old-encryption-key",
      hostA.bootstrap.encryptionKey,
    ],
    { env: cliEnv, encoding: "utf8" },
  );

  // Boot fresh instance on restored DB with dstKey and verify data
  const restoredRuntime = resolveRuntimeSecrets(dstDbPath);
  const restoredDb = createDatabase({
    port: 0,
    host: "127.0.0.1",
    databasePath: dstDbPath,
    encryptionKey: dstKey,
    adminAuthKey: restoredRuntime.values.adminAuthKey,
    sessionSecret: restoredRuntime.values.sessionSecret,
    mcpBearerToken: restoredRuntime.values.mcpBearerToken,
    trustProxy: false,
    runtimeSecrets: restoredRuntime,
  });
  t.after(() => restoredDb.sqlite.close());

  assert.equal(getSystemSettings(restoredDb).defaultSearchModel, "cli-restored-model");
  assert.equal(listProviderKeys(restoredDb, "tavily").length, 1);
});

test("fresh boot with auto-generated APP_ENCRYPTION_KEY and boilerplate env defaults hot-restores cleanly, handles Unicode filenames, rapid repeat restores, and surfaces S3 502 errors", async (t) => {
  const bucket = new InMemoryS3Bucket();
  setBackupStorageFactoryForTests((settings) => bucket.createStorage(settings));
  t.after(() => setBackupStorageFactoryForTests(null));

  const tempRootA = mkdtempSync(join(tmpdir(), "bitsearch-reg-src-"));
  const tempRootB = mkdtempSync(join(tmpdir(), "bitsearch-reg-fresh-"));
  t.after(() => {
    rmSync(tempRootA, { recursive: true, force: true });
    rmSync(tempRootB, { recursive: true, force: true });
  });

  // Source host with encrypted provider keys and S3 config
  const hostA = await createInstance({
    tempRoot: tempRootA,
    encryptionKey: "33".repeat(32),
  });
  t.after(() => hostA.close());

  importKeys(
    hostA.context.db,
    "tavily",
    ["tvly-regression-key-1"],
    ["dr"],
    hostA.bootstrap.encryptionKey,
  );
  await fetch(`${hostA.baseUrl}/api/admin/backup/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: hostA.cookie },
    body: JSON.stringify({
      enabled: true,
      endpoint: "http://192.168.2.10:9000",
      region: "us-east-1",
      bucket: "source-bucket",
      prefix: "bitsearch/backups/",
      accessKeyId: "source-s3-key",
      secretAccessKey: "source-s3-secret",
      forcePathStyle: true,
      schedulePreset: "daily_0300",
      cronExpression: "0 3 * * *",
      retentionCount: 15,
    }),
  });

  const downloadRes = await fetch(`${hostA.baseUrl}/api/admin/backup/download`, {
    headers: { cookie: hostA.cookie },
  });
  assert.equal(downloadRes.status, 200);
  const archive = Buffer.from(await downloadRes.arrayBuffer());

  // Fresh host B: NO APP_ENCRYPTION_KEY env (auto-generated on first boot, persisted like main.ts)
  // AND boilerplate non-credential env defaults (like .env.example / docker-compose)
  const hostB = await createInstance({
    tempRoot: tempRootB,
    backupEnv: {
      enabled: false,
      region: "us-east-1",
      prefix: "bitsearch/backups/",
      forcePathStyle: true,
      cronExpression: "0 3 * * *",
      retentionCount: 30,
    },
  });
  persistRuntimeSecrets(hostB.bootstrap.runtimeSecrets);
  t.after(() => hostB.close());

  // Boilerplate defaults without bucket/endpoint/credentials must report source="default"
  const cfgBeforeRes = await fetch(`${hostB.baseUrl}/api/admin/backup/config`, {
    headers: { cookie: hostB.cookie },
  });
  const cfgBefore = (await cfgBeforeRes.json()) as BackupConfigRecord;
  assert.equal(cfgBefore.source, "default");

  // Restore #1 with encoded Unicode filename + oldEncryptionKey on auto-generated fresh host
  const restore1Res = await fetch(`${hostB.baseUrl}/api/admin/backup/restore/upload`, {
    method: "POST",
    headers: {
      cookie: hostB.cookie,
      "content-type": "application/octet-stream",
      "x-backup-filename": encodeURIComponent("局域网备份-2026.bsbak"),
      "x-backup-old-encryption-key": hostA.bootstrap.encryptionKey,
      "x-backup-preserve-s3-config": "true",
    },
    body: archive,
  });
  assert.equal(restore1Res.status, 200);
  const restore1 = (await restore1Res.json()) as BackupRestoreResult;
  assert.equal(restore1.reencrypted, true);
  assert.equal(restore1.preservedCurrentS3Config, false);
  assert.equal(listProviderKeys(hostB.context.db, "tavily").length, 1);

  // Because Host B had no S3 config, Host A's S3 config was adopted and re-encrypted cleanly
  const cfgAfterRes = await fetch(`${hostB.baseUrl}/api/admin/backup/config`, {
    headers: { cookie: hostB.cookie },
  });
  const cfgAfter = (await cfgAfterRes.json()) as BackupConfigRecord;
  assert.equal(cfgAfter.source, "database");
  assert.equal(cfgAfter.bucket, "source-bucket");

  // Immediate second restore within the same second must NOT collide on pre-restore filename
  const restore2Res = await fetch(`${hostB.baseUrl}/api/admin/backup/restore/upload`, {
    method: "POST",
    headers: {
      cookie: hostB.cookie,
      "content-type": "application/octet-stream",
      "x-backup-filename": "repeat.bsbak",
      "x-backup-old-encryption-key": hostA.bootstrap.encryptionKey,
      "x-backup-preserve-s3-config": "true",
    },
    body: archive,
  });
  assert.equal(restore2Res.status, 200);
  const restore2 = (await restore2Res.json()) as BackupRestoreResult;
  assert.notEqual(restore1.preRestoreSnapshotPath, restore2.preRestoreSnapshotPath);

  // Upstream S3 failure on list/download returns 502 with descriptive message instead of 500
  setBackupStorageFactoryForTests(() => ({
    testConnection: async () => { throw new Error("Simulated S3 unreachable"); },
    putBackupObject: async () => { throw new Error("Simulated S3 unreachable"); },
    listBackupObjects: async () => { throw new Error("Simulated S3 bucket missing"); },
    getBackupObject: async () => { throw new Error("Simulated S3 unreachable"); },
    deleteBackupObject: async () => { throw new Error("Simulated S3 unreachable"); },
  }));
  const failedListRes = await fetch(`${hostB.baseUrl}/api/admin/backup/snapshots`, {
    headers: { cookie: hostB.cookie },
  });
  assert.equal(failedListRes.status, 502);
  const failedListBody = (await failedListRes.json()) as { message: string };
  assert.match(failedListBody.message, /Simulated S3 bucket missing/);
});

test("CLI --dry-run --file does not create bitsearch.db or runtime-secrets.json", async (t) => {
  const tempRootA = mkdtempSync(join(tmpdir(), "bitsearch-dry-src-"));
  const tempRootB = mkdtempSync(join(tmpdir(), "bitsearch-dry-dst-"));
  t.after(() => {
    rmSync(tempRootA, { recursive: true, force: true });
    rmSync(tempRootB, { recursive: true, force: true });
  });

  const hostA = await createInstance({
    tempRoot: tempRootA,
    encryptionKey: "44".repeat(32),
  });
  t.after(() => hostA.close());

  const downloadRes = await fetch(`${hostA.baseUrl}/api/admin/backup/download`, {
    headers: { cookie: hostA.cookie },
  });
  const archivePath = join(tempRootB, "dry.bsbak");
  writeFileSync(archivePath, Buffer.from(await downloadRes.arrayBuffer()));

  const dstDbPath = join(tempRootB, "data", "bitsearch.db");
  const dstSecretsPath = join(tempRootB, "data", "runtime-secrets.json");
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/server/cli/restore-backup.ts",
      "--file",
      archivePath,
      "--old-encryption-key",
      hostA.bootstrap.encryptionKey,
      "--dry-run",
    ],
    {
      env: { ...process.env, DATABASE_PATH: dstDbPath },
      encoding: "utf8",
    },
  );

  assert.equal(existsSync(dstDbPath), false);
  assert.equal(existsSync(dstSecretsPath), false);
});
