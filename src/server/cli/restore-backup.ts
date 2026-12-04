import fs from "node:fs";
import path from "node:path";
import { readBootstrapConfig } from "../bootstrap.js";
import { createDatabase } from "../db/database.js";
import { createAdminSessionStore } from "../lib/admin-session.js";
import { decodeBackupArchive, inspectBackupArchive } from "../lib/backup-archive.js";
import { persistRuntimeSecrets } from "../lib/runtime-secrets.js";
import { createBackupStorage } from "../services/backup-s3-client.js";
import {
  getActiveS3Settings,
  restoreFromBackupArchive,
} from "../services/backup-service.js";

interface CliArgs {
  filePath?: string;
  fromS3: boolean;
  s3Key?: string;
  oldEncryptionKey?: string;
  preserveS3Config: boolean;
  dryRun: boolean;
}

function printUsage(): void {
  console.log(`BitSearch Backup Restore CLI

Usage:
  npm run backup:restore -- --file <path/to/backup.bsbak> [options]
  npm run backup:restore -- --from-s3 [--key <s3-object-key>] [options]

Options:
  --file <path>                 Restore from a local .bsbak archive file
  --from-s3                     Download and restore from configured S3 storage
  --key <object-key>            Specific S3 object key (defaults to latest .bsbak snapshot)
  --old-encryption-key <key>    Original APP_ENCRYPTION_KEY if different from current instance
  --overwrite-s3-config         Overwrite local S3 backup config with the one inside the backup
  --dry-run                     Validate and decrypt archive without modifying the database
  --help                        Show this help message
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    fromS3: false,
    preserveS3Config: true,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      printUsage();
      process.exit(0);
    } else if (token === "--file") {
      args.filePath = argv[++i];
    } else if (token === "--from-s3") {
      args.fromS3 = true;
    } else if (token === "--key") {
      args.s3Key = argv[++i];
    } else if (token === "--old-encryption-key") {
      args.oldEncryptionKey = argv[++i];
    } else if (token === "--overwrite-s3-config") {
      args.preserveS3Config = false;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  if (!args.filePath && !args.fromS3) {
    throw new Error("Specify either --file <path> or --from-s3.");
  }
  if (args.filePath && args.fromS3) {
    throw new Error("Specify only one of --file or --from-s3.");
  }

  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const bootstrap = readBootstrapConfig();

  // Pure dry-run on a local file should not create or touch database / runtime-secrets files.
  if (args.dryRun && args.filePath) {
    const resolvedPath = path.resolve(args.filePath);
    const archiveBuffer = fs.readFileSync(resolvedPath);
    const header = inspectBackupArchive(archiveBuffer);
    const decryptKey = args.oldEncryptionKey?.trim() || bootstrap.encryptionKey;
    const decoded = decodeBackupArchive(archiveBuffer, decryptKey);
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          source: resolvedPath,
          createdAt: header.createdAt,
          uncompressedBytes: decoded.sqliteBuffer.length,
          sha256: header.sha256,
          keyMatched: true,
          wouldReencrypt: decryptKey !== bootstrap.encryptionKey,
        },
        null,
        2,
      ),
    );
    return;
  }

  const db = createDatabase(bootstrap);
  if (!args.dryRun) {
    persistRuntimeSecrets(bootstrap.runtimeSecrets);
  }

  const context = {
    bootstrap,
    db,
    adminSessions: createAdminSessionStore(bootstrap.sessionSecret),
  };

  try {
    let archiveBuffer: Buffer;
    let sourceLabel: string;

    if (args.filePath) {
      const resolvedPath = path.resolve(args.filePath);
      archiveBuffer = fs.readFileSync(resolvedPath);
      sourceLabel = resolvedPath;
    } else {
      const settings = getActiveS3Settings(db, bootstrap);
      const storage = createBackupStorage(settings);
      let targetKey = args.s3Key?.trim();
      if (!targetKey) {
        const snapshots = await storage.listBackupObjects();
        if (snapshots.length === 0) {
          throw new Error(`No .bsbak snapshots found in bucket "${settings.bucket}" under prefix "${settings.prefix}".`);
        }
        targetKey = snapshots[0].key;
      }
      console.log(`Downloading s3://${settings.bucket}/${targetKey} ...`);
      archiveBuffer = await storage.getBackupObject(targetKey);
      sourceLabel = targetKey;
    }

    const header = inspectBackupArchive(archiveBuffer);
    if (args.dryRun) {
      const decryptKey = args.oldEncryptionKey?.trim() || bootstrap.encryptionKey;
      const decoded = decodeBackupArchive(archiveBuffer, decryptKey);
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            source: sourceLabel,
            createdAt: header.createdAt,
            uncompressedBytes: decoded.sqliteBuffer.length,
            sha256: header.sha256,
            keyMatched: true,
            wouldReencrypt: decryptKey !== bootstrap.encryptionKey,
          },
          null,
          2,
        ),
      );
      return;
    }

    const result = await restoreFromBackupArchive(context, archiveBuffer, {
      trigger: "restore_cli",
      sourceLabel,
      oldEncryptionKey: args.oldEncryptionKey,
      preserveCurrentS3Config: args.preserveS3Config,
    });

    console.log("Backup restored successfully:");
    console.log(JSON.stringify(result, null, 2));
  } finally {
    try {
      context.db.sqlite.close();
    } catch {
      // Ignore close error on exit
    }
  }
}

main().catch((error) => {
  console.error("Backup restore failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
