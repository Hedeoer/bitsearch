import { CheckCircle2, Cloud, Loader2, PlugZap, Save, XCircle } from "lucide-react";
import type {
  BackupConfigRecord,
  BackupConnectionTestResult,
  BackupSchedulePreset,
} from "@shared/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { formatDateTime } from "../../format";

export interface BackupConfigDraft {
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
  retentionCount: string;
}

const PRESET_CRONS: Record<Exclude<BackupSchedulePreset, "custom">, string> = {
  every_6h: "0 */6 * * *",
  every_12h: "0 */12 * * *",
  daily_0300: "0 3 * * *",
};

type BackupConfigCardProps = Readonly<{
  config: BackupConfigRecord | null;
  draft: BackupConfigDraft;
  isDirty: boolean;
  isSaving: boolean;
  isTesting: boolean;
  testResult: BackupConnectionTestResult | null;
  onChange: (patch: Partial<BackupConfigDraft>) => void;
  onSave: () => void;
  onTest: () => void;
}>;

export function BackupConfigCard(props: BackupConfigCardProps) {
  const { config, draft } = props;

  function handlePresetChange(value: BackupSchedulePreset) {
    if (value === "custom") {
      props.onChange({ schedulePreset: "custom" });
      return;
    }
    props.onChange({
      schedulePreset: value,
      cronExpression: PRESET_CRONS[value],
    });
  }

  return (
    <Card className="border-border/70">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Cloud className="size-4 text-primary" />
            <CardTitle className="text-base">S3 Storage & Schedule</CardTitle>
            {config ? (
              <Badge variant="neutral" className="text-[11px] uppercase">
                {config.source === "database"
                  ? "Saved in DB"
                  : config.source === "env"
                    ? "From .env"
                    : "Not Configured"}
              </Badge>
            ) : null}
          </div>
          <CardDescription>
            Full encrypted SQLite snapshots (<code className="font-mono text-xs">.bsbak</code>) encrypted with <code className="font-mono text-xs">APP_ENCRYPTION_KEY</code> before upload.
          </CardDescription>
        </div>

        <div className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
          <Label htmlFor="backup-enabled" className="text-xs font-medium">
            Scheduled Backups
          </Label>
          <Switch
            id="backup-enabled"
            checked={draft.enabled}
            onCheckedChange={(checked) => props.onChange({ enabled: checked })}
          />
        </div>
      </CardHeader>

      <CardContent className="grid gap-5">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="backup-endpoint">S3 Endpoint URL</Label>
            <Input
              id="backup-endpoint"
              className="font-mono text-xs"
              placeholder="https://s3.example.com or http://192.168.1.10:9000 (blank for AWS)"
              value={draft.endpoint}
              onChange={(event) => props.onChange({ endpoint: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              Leave blank for AWS S3, or enter your R2 / MinIO / RustFS / OSS / COS endpoint.
            </p>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-region">Region</Label>
            <Input
              id="backup-region"
              className="font-mono text-xs"
              placeholder="us-east-1 or auto"
              value={draft.region}
              onChange={(event) => props.onChange({ region: event.target.value })}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-bucket">Bucket Name</Label>
            <Input
              id="backup-bucket"
              className="font-mono text-xs"
              placeholder="bitsearch-backups"
              value={draft.bucket}
              onChange={(event) => props.onChange({ bucket: event.target.value })}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-prefix">Object Key Prefix</Label>
            <Input
              id="backup-prefix"
              className="font-mono text-xs"
              placeholder="bitsearch/backups/"
              value={draft.prefix}
              onChange={(event) => props.onChange({ prefix: event.target.value })}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-access-key">Access Key ID</Label>
            <Input
              id="backup-access-key"
              className="font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
              value={draft.accessKeyId}
              onChange={(event) => props.onChange({ accessKeyId: event.target.value })}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-secret-key">Secret Access Key</Label>
            <Input
              id="backup-secret-key"
              className="font-mono text-xs"
              type="password"
              autoComplete="new-password"
              placeholder={
                config?.hasSecretAccessKey
                  ? `Saved (${config.secretAccessKeyPreview ?? "********"}) — leave blank to keep`
                  : "Enter secret access key"
              }
              value={draft.secretAccessKey}
              onChange={(event) => props.onChange({ secretAccessKey: event.target.value })}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-3.5 py-2.5">
          <div className="space-y-0.5">
            <Label htmlFor="backup-path-style" className="text-sm font-medium">
              Force Path-Style URLs
            </Label>
            <p className="text-xs text-muted-foreground">
              Enable for MinIO, RustFS, Garage, or IP-based endpoints (<code className="font-mono">endpoint/bucket/key</code>).
            </p>
          </div>
          <Switch
            id="backup-path-style"
            checked={draft.forcePathStyle}
            onCheckedChange={(checked) => props.onChange({ forcePathStyle: checked })}
          />
        </div>

        <Separator />

        <div className="grid gap-4 md:grid-cols-3">
          <div className="grid gap-1.5">
            <Label>Schedule Preset</Label>
            <Select
              value={draft.schedulePreset}
              onValueChange={(value) => handlePresetChange(value as BackupSchedulePreset)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="daily_0300">Daily at 03:00 (0 3 * * *)</SelectItem>
                <SelectItem value="every_6h">Every 6 hours (0 */6 * * *)</SelectItem>
                <SelectItem value="every_12h">Every 12 hours (0 */12 * * *)</SelectItem>
                <SelectItem value="custom">Custom Cron</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-cron">5-Field Cron Expression</Label>
            <Input
              id="backup-cron"
              className="font-mono text-xs"
              disabled={draft.schedulePreset !== "custom"}
              placeholder="0 3 * * *"
              value={draft.cronExpression}
              onChange={(event) => props.onChange({ cronExpression: event.target.value })}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="backup-retention">Retain Latest Snapshots</Label>
            <Input
              id="backup-retention"
              type="number"
              min={1}
              max={3650}
              value={draft.retentionCount}
              onChange={(event) => props.onChange({ retentionCount: event.target.value })}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            Server timezone: <strong className="font-mono text-foreground">{config?.serverTimezone ?? "UTC"}</strong>
            {config?.nextRunAt ? (
              <>
                {" · "}Next scheduled backup:{" "}
                <strong className="font-mono text-foreground">{formatDateTime(config.nextRunAt)}</strong>
              </>
            ) : (
              <> · Schedule paused</>
            )}
          </span>
          <span>Old snapshots are pruned only after a new backup uploads successfully.</span>
        </div>

        {props.testResult ? (
          <div
            className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs ${
              props.testResult.ok
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-destructive/30 bg-destructive/10 text-destructive"
            }`}
          >
            {props.testResult.ok ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
            ) : (
              <XCircle className="mt-0.5 size-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <p className="font-medium">{props.testResult.message}</p>
              <p className="opacity-80">Latency: {props.testResult.durationMs} ms</p>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm"
            type="button"
            variant="secondary"
            disabled={props.isTesting || props.isSaving}
            onClick={props.onTest}
          >
            {props.isTesting ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
            Test Connection
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={props.isSaving || (!props.isDirty && Boolean(config?.updatedAt))}
            onClick={props.onSave}
          >
            {props.isSaving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            Save Configuration
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
