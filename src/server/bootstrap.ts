import path from "node:path";
import type { RuntimeSecretsState } from "./lib/runtime-secrets.js";
import { resolveRuntimeSecrets } from "./lib/runtime-secrets.js";

export type CookieSecureMode = "auto" | "true" | "false";

export interface BackupEnvDefaults {
  enabled?: boolean;
  endpoint?: string;
  region?: string;
  bucket?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  cronExpression?: string;
  retentionCount?: number;
}

export interface BootstrapConfig {
  port: number;
  host: string;
  databasePath: string;
  encryptionKey: string;
  adminAuthKey: string;
  sessionSecret: string;
  mcpBearerToken: string;
  trustProxy: boolean;
  cookieSecure?: CookieSecureMode;
  allowPrivateHttp?: boolean;
  backupEnv?: BackupEnvDefaults;
  backupMaxUploadMb?: number;
  runtimeSecrets: RuntimeSecretsState;
}

const DEFAULT_DATABASE_PATH = path.resolve(process.cwd(), "data/bitsearch.db");
const DEFAULT_BACKUP_MAX_UPLOAD_MB = 100;

function readString(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function readOptionalString(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function readPort(): number {
  const raw = process.env.APP_PORT?.trim();
  const parsed = raw ? Number(raw) : 8097;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid APP_PORT: ${raw}`);
  }
  return parsed;
}

function readBooleanEnv(name: string, defaultValue: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) {
    return defaultValue;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  if (value === "1" || value === "true") {
    return true;
  }
  throw new Error(`Invalid ${name}: ${process.env[name]}`);
}

function readOptionalBooleanEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) {
    return undefined;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  if (value === "1" || value === "true") {
    return true;
  }
  throw new Error(`Invalid ${name}: ${process.env[name]}`);
}

function readOptionalPositiveIntEnv(name: string, max: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

function readCookieSecure(): CookieSecureMode {
  const value = process.env.COOKIE_SECURE?.trim().toLowerCase();
  if (!value || value === "auto") {
    return "auto";
  }
  if (value === "1" || value === "true") {
    return "true";
  }
  if (value === "0" || value === "false") {
    return "false";
  }
  throw new Error(`Invalid COOKIE_SECURE: ${process.env.COOKIE_SECURE}`);
}

function readBackupEnvDefaults(): BackupEnvDefaults {
  return {
    enabled: readOptionalBooleanEnv("BACKUP_ENABLED"),
    endpoint: readOptionalString("BACKUP_S3_ENDPOINT"),
    region: readOptionalString("BACKUP_S3_REGION"),
    bucket: readOptionalString("BACKUP_S3_BUCKET"),
    prefix: readOptionalString("BACKUP_S3_PREFIX"),
    accessKeyId: readOptionalString("BACKUP_S3_ACCESS_KEY_ID"),
    secretAccessKey: readOptionalString("BACKUP_S3_SECRET_ACCESS_KEY"),
    forcePathStyle: readOptionalBooleanEnv("BACKUP_S3_FORCE_PATH_STYLE"),
    cronExpression: readOptionalString("BACKUP_SCHEDULE_CRON"),
    retentionCount: readOptionalPositiveIntEnv("BACKUP_RETENTION_COUNT", 3650),
  };
}

export function getEffectiveCookieSecure(config: BootstrapConfig): CookieSecureMode {
  return config.cookieSecure ?? "auto";
}

export function getEffectiveAllowPrivateHttp(config: BootstrapConfig): boolean {
  return config.allowPrivateHttp ?? true;
}

export function getEffectiveBackupMaxUploadMb(config: BootstrapConfig): number {
  return config.backupMaxUploadMb ?? DEFAULT_BACKUP_MAX_UPLOAD_MB;
}

export function readBootstrapConfig(): BootstrapConfig {
  const databasePath = readString("DATABASE_PATH", DEFAULT_DATABASE_PATH);
  const runtimeSecrets = resolveRuntimeSecrets(databasePath);
  return {
    port: readPort(),
    host: readString("APP_HOST", "0.0.0.0"),
    databasePath,
    encryptionKey: runtimeSecrets.values.encryptionKey,
    adminAuthKey: runtimeSecrets.values.adminAuthKey,
    sessionSecret: runtimeSecrets.values.sessionSecret,
    mcpBearerToken: runtimeSecrets.values.mcpBearerToken,
    trustProxy: readBooleanEnv("TRUST_PROXY", false),
    cookieSecure: readCookieSecure(),
    allowPrivateHttp: readBooleanEnv("ALLOW_PRIVATE_HTTP", true),
    backupEnv: readBackupEnvDefaults(),
    backupMaxUploadMb: readOptionalPositiveIntEnv("BACKUP_MAX_UPLOAD_MB", 1024) ?? DEFAULT_BACKUP_MAX_UPLOAD_MB,
    runtimeSecrets,
  };
}
