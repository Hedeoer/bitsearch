import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CloudUpload,
  Download,
  HardDriveDownload,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  BackupConfigRecord,
  BackupConnectionTestResult,
  BackupRestoreResult,
  BackupRunRecord,
  BackupRunResult,
  BackupSnapshotRecord,
} from "@shared/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { apiRequest, apiUploadBinary } from "../api";
import type { ToastTone } from "../components/Feedback";
import {
  BackupConfigCard,
  type BackupConfigDraft,
} from "../components/backups/BackupConfigCard";
import {
  BackupRestoreDialog,
  type RestoreTarget,
} from "../components/backups/BackupRestoreDialog";
import { formatBytes, formatDateTime, formatDuration } from "../format";

type BackupsWorkspaceProps = Readonly<{
  onToast: (type: ToastTone, message: string) => void;
  onDataRestored: () => Promise<void>;
  refreshNonce: number;
}>;

const EMPTY_DRAFT: BackupConfigDraft = {
  enabled: false,
  endpoint: "",
  region: "us-east-1",
  bucket: "",
  prefix: "bitsearch/backups/",
  accessKeyId: "",
  secretAccessKey: "",
  forcePathStyle: true,
  schedulePreset: "daily_0300",
  cronExpression: "0 3 * * *",
  retentionCount: "30",
};

function configToDraft(config: BackupConfigRecord): BackupConfigDraft {
  return {
    enabled: config.enabled,
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    prefix: config.prefix,
    accessKeyId: config.accessKeyId,
    secretAccessKey: "",
    forcePathStyle: config.forcePathStyle,
    schedulePreset: config.schedulePreset,
    cronExpression: config.cronExpression,
    retentionCount: String(config.retentionCount),
  };
}

function isDraftEqual(left: BackupConfigDraft, right: BackupConfigDraft): boolean {
  return (
    left.enabled === right.enabled
    && left.endpoint === right.endpoint
    && left.region === right.region
    && left.bucket === right.bucket
    && left.prefix === right.prefix
    && left.accessKeyId === right.accessKeyId
    && left.secretAccessKey === right.secretAccessKey
    && left.forcePathStyle === right.forcePathStyle
    && left.schedulePreset === right.schedulePreset
    && left.cronExpression === right.cronExpression
    && left.retentionCount === right.retentionCount
  );
}

function formatTriggerLabel(trigger: BackupRunRecord["trigger"]): string {
  switch (trigger) {
    case "scheduled":
      return "Scheduled";
    case "manual":
      return "Manual";
    case "restore_s3":
      return "Restore (S3)";
    case "restore_upload":
      return "Restore (Upload)";
    case "restore_cli":
      return "Restore (CLI)";
  }
}

export function BackupsWorkspace(props: BackupsWorkspaceProps) {
  const [config, setConfig] = useState<BackupConfigRecord | null>(null);
  const [draft, setDraft] = useState<BackupConfigDraft>(EMPTY_DRAFT);
  const [snapshots, setSnapshots] = useState<BackupSnapshotRecord[]>([]);
  const [snapshotsError, setSnapshotsError] = useState<string | null>(null);
  const [runs, setRuns] = useState<BackupRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingSnapshots, setLoadingSnapshots] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<BackupSnapshotRecord | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(null);
  const [testResult, setTestResult] = useState<BackupConnectionTestResult | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const canQueryS3 = Boolean(config && config.bucket && config.accessKeyId && config.hasSecretAccessKey);

  const loadSnapshots = useCallback(async () => {
    setLoadingSnapshots(true);
    setSnapshotsError(null);
    try {
      const res = await apiRequest<{ snapshots: BackupSnapshotRecord[] }>("GET", "/admin/backup/snapshots");
      if (!res.ok) {
        setSnapshots([]);
        if (res.message !== "backup_s3_not_configured") {
          setSnapshotsError(res.message);
        }
        return;
      }
      setSnapshots(res.data.snapshots);
    } finally {
      setLoadingSnapshots(false);
    }
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [configRes, runsRes] = await Promise.all([
        apiRequest<BackupConfigRecord>("GET", "/admin/backup/config"),
        apiRequest<{ runs: BackupRunRecord[] }>("GET", "/admin/backup/runs?limit=30"),
      ]);
      if (configRes.ok) {
        setConfig(configRes.data);
        setDraft(configToDraft(configRes.data));
        if (configRes.data.bucket && configRes.data.accessKeyId && configRes.data.hasSecretAccessKey) {
          void loadSnapshots();
        } else {
          setSnapshots([]);
          setSnapshotsError(null);
        }
      }
      if (runsRes.ok) {
        setRuns(runsRes.data.runs);
      }
    } finally {
      setLoading(false);
    }
  }, [loadSnapshots]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [configRes, runsRes] = await Promise.all([
          apiRequest<BackupConfigRecord>("GET", "/admin/backup/config"),
          apiRequest<{ runs: BackupRunRecord[] }>("GET", "/admin/backup/runs?limit=30"),
        ]);
        if (!active) {
          return;
        }
        if (configRes.ok) {
          setConfig(configRes.data);
          setDraft(configToDraft(configRes.data));
          if (configRes.data.bucket && configRes.data.accessKeyId && configRes.data.hasSecretAccessKey) {
            void loadSnapshots();
          } else {
            setSnapshots([]);
            setSnapshotsError(null);
          }
        }
        if (runsRes.ok) {
          setRuns(runsRes.data.runs);
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [loadSnapshots, props.refreshNonce]);

  const baselineDraft = config ? configToDraft(config) : EMPTY_DRAFT;
  const isDirty = !isDraftEqual(draft, baselineDraft);

  function updateDraft(patch: Partial<BackupConfigDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  async function handleSaveConfig() {
    const retention = Number.parseInt(draft.retentionCount, 10);
    if (!Number.isInteger(retention) || retention < 1 || retention > 3650) {
      props.onToast("warning", "Retention count must be an integer between 1 and 3650");
      return;
    }

    setIsSaving(true);
    try {
      const res = await apiRequest<BackupConfigRecord>("PUT", "/admin/backup/config", {
        enabled: draft.enabled,
        endpoint: draft.endpoint.trim(),
        region: draft.region.trim() || "us-east-1",
        bucket: draft.bucket.trim(),
        prefix: draft.prefix.trim(),
        accessKeyId: draft.accessKeyId.trim(),
        secretAccessKey: draft.secretAccessKey.trim() || undefined,
        forcePathStyle: draft.forcePathStyle,
        schedulePreset: draft.schedulePreset,
        cronExpression: draft.cronExpression.trim(),
        retentionCount: retention,
      });
      if (!res.ok) {
        props.onToast("error", `Failed to save backup config: ${res.message}`);
        return;
      }
      setConfig(res.data);
      setDraft(configToDraft(res.data));
      props.onToast("success", "Backup configuration saved");
      if (res.data.bucket && res.data.accessKeyId && res.data.hasSecretAccessKey) {
        void loadSnapshots();
      }
    } finally {
      setIsSaving(false);
    }
  }

  async function handleTestConnection() {
    setIsTesting(true);
    setTestResult(null);
    try {
      const useSavedSecret = !draft.secretAccessKey.trim() && Boolean(config?.hasSecretAccessKey);
      const res = await apiRequest<BackupConnectionTestResult>("POST", "/admin/backup/test", {
        endpoint: draft.endpoint.trim(),
        region: draft.region.trim() || "us-east-1",
        bucket: draft.bucket.trim(),
        prefix: draft.prefix.trim(),
        accessKeyId: draft.accessKeyId.trim(),
        secretAccessKey: draft.secretAccessKey.trim() || undefined,
        useSavedSecret,
        forcePathStyle: draft.forcePathStyle,
      });
      if (!res.ok) {
        setTestResult({
          ok: false,
          message: res.message,
          durationMs: 0,
          snapshotCount: 0,
        });
        return;
      }
      setTestResult(res.data);
    } finally {
      setIsTesting(false);
    }
  }

  async function handleRunBackupNow() {
    setIsBackingUp(true);
    try {
      const res = await apiRequest<BackupRunResult>("POST", "/admin/backup/run");
      if (!res.ok) {
        props.onToast("error", `Backup failed: ${res.message}`);
        return;
      }
      if (res.data.run.status === "failed") {
        props.onToast("error", res.data.run.errorMessage ?? "Backup upload failed");
      } else {
        props.onToast(
          "success",
          `Backup uploaded (${formatBytes(res.data.run.sizeBytes)})${
            res.data.run.prunedCount > 0 ? `, pruned ${res.data.run.prunedCount} old snapshot(s)` : ""
          }`,
        );
      }
      await loadAll();
    } finally {
      setIsBackingUp(false);
    }
  }

  async function downloadArchiveFromApi(url: string, fallbackFileName: string) {
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "same-origin",
      });
      if (!response.ok) {
        const text = await response.text();
        let message = text || `HTTP ${response.status}`;
        try {
          const json = JSON.parse(text) as { error?: string; message?: string };
          message = json.message ?? json.error ?? message;
        } catch {
          // keep raw text
        }
        props.onToast("error", `Download failed: ${message}`);
        return;
      }

      const disposition = response.headers.get("content-disposition") ?? "";
      const fileMatch = /filename="([^"]+)"/i.exec(disposition);
      const fileName = fileMatch?.[1] || fallbackFileName;
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      props.onToast(
        "error",
        `Download failed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  function handleDownloadLocalBackup() {
    void downloadArchiveFromApi("/api/admin/backup/download", "bitsearch-backup.bsbak");
  }

  function handleDownloadRemoteSnapshot(key: string) {
    const fallbackName = key.split("/").pop() || "bitsearch-backup.bsbak";
    void downloadArchiveFromApi(
      `/api/admin/backup/snapshots/download?key=${encodeURIComponent(key)}`,
      fallbackName,
    );
  }

  async function handleDeleteSnapshot(snapshot: BackupSnapshotRecord) {
    setDeletingKey(snapshot.key);
    try {
      const res = await apiRequest<{ deleted: boolean }>("DELETE", "/admin/backup/snapshots", {
        key: snapshot.key,
      });
      if (!res.ok) {
        props.onToast("error", `Delete failed: ${res.message}`);
        return;
      }
      props.onToast("success", `Deleted snapshot ${snapshot.fileName}`);
      setPendingDelete(null);
      await loadSnapshots();
    } finally {
      setDeletingKey(null);
    }
  }

  async function handleConfirmRestore(options: {
    oldEncryptionKey: string;
    preserveCurrentS3Config: boolean;
  }) {
    if (!restoreTarget) {
      return;
    }
    setIsRestoring(true);
    try {
      let res;
      if (restoreTarget.kind === "s3") {
        res = await apiRequest<BackupRestoreResult>("POST", "/admin/backup/restore/s3", {
          key: restoreTarget.key,
          oldEncryptionKey: options.oldEncryptionKey || undefined,
          preserveCurrentS3Config: options.preserveCurrentS3Config,
        });
      } else {
        const headers: Record<string, string> = {
          "x-backup-filename": encodeURIComponent(restoreTarget.file.name),
          "x-backup-preserve-s3-config": options.preserveCurrentS3Config ? "true" : "false",
        };
        if (options.oldEncryptionKey) {
          headers["x-backup-old-encryption-key"] = options.oldEncryptionKey;
        }
        res = await apiUploadBinary<BackupRestoreResult>(
          "/admin/backup/restore/upload",
          restoreTarget.file,
          headers,
        );
      }

      if (!res.ok) {
        props.onToast("error", `Restore failed: ${res.message}`);
        return;
      }

      const stats = res.data.restoredStats;
      props.onToast(
        "success",
        `Restored ${stats.providerConfigs} providers, ${stats.providerKeys} keys, and ${stats.requestLogs} logs${
          res.data.reencrypted ? " (re-encrypted with current key)" : ""
        }.`,
      );
      setRestoreTarget(null);
      await Promise.all([props.onDataRestored(), loadAll()]);
    } finally {
      setIsRestoring(false);
    }
  }

  const latestScheduledRun = runs.find((run) => run.trigger === "scheduled") ?? null;

  return (
    <div className="grid gap-5">
      <input
        ref={uploadInputRef}
        type="file"
        accept=".bsbak,application/octet-stream"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) {
            setRestoreTarget({ kind: "upload", file });
          }
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 bg-card px-4 py-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold">Disaster Recovery & S3 Backups</h2>
          <p className="text-xs text-muted-foreground">
            Back up the complete SQLite database to S3-compatible storage or restore a previous <code className="font-mono">.bsbak</code> archive in-place.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={handleDownloadLocalBackup}
          >
            <HardDriveDownload className="size-4" />
            Download Local Backup
          </Button>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => uploadInputRef.current?.click()}
          >
            <Upload className="size-4" />
            Upload & Restore
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={isBackingUp || !canQueryS3}
            onClick={() => void handleRunBackupNow()}
          >
            {isBackingUp ? <Loader2 className="size-4 animate-spin" /> : <CloudUpload className="size-4" />}
            Back Up Now
          </Button>
        </div>
      </div>

      {config?.enabled && latestScheduledRun?.status === "failed" ? (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-0.5">
            <p className="font-semibold">
              Latest scheduled backup failed ({formatDateTime(latestScheduledRun.createdAt)})
            </p>
            <p className="font-mono">{latestScheduledRun.errorMessage ?? "Unknown error"}</p>
          </div>
        </div>
      ) : null}

      <BackupConfigCard
        config={config}
        draft={draft}
        isDirty={isDirty}
        isSaving={isSaving}
        isTesting={isTesting}
        testResult={testResult}
        onChange={updateDraft}
        onSave={() => void handleSaveConfig()}
        onTest={() => void handleTestConnection()}
      />

      <Card className="border-border/70">
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div>
            <CardTitle className="text-base">Remote S3 Snapshots</CardTitle>
            <CardDescription>
              Encrypted <code className="font-mono text-xs">.bsbak</code> archives under{" "}
              <code className="font-mono text-xs">{config?.bucket ? `${config.bucket}/${config.prefix}` : "(unconfigured)"}</code>
            </CardDescription>
          </div>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            disabled={loadingSnapshots || !canQueryS3}
            onClick={() => void loadSnapshots()}
          >
            <RefreshCw className={`size-3.5 ${loadingSnapshots ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </CardHeader>
        <CardContent>
          {!canQueryS3 ? (
            <p className="text-xs text-muted-foreground">
              Save valid S3 bucket credentials above to browse and restore remote snapshots.
            </p>
          ) : snapshotsError ? (
            <p className="text-xs text-destructive">Failed to list snapshots: {snapshotsError}</p>
          ) : snapshots.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {loadingSnapshots ? "Loading remote snapshots..." : "No .bsbak snapshots found in this prefix yet."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Snapshot</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {snapshots.map((snapshot) => (
                    <TableRow key={snapshot.key}>
                      <TableCell className="font-mono text-xs">{snapshot.fileName}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDateTime(snapshot.lastModified)}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {formatBytes(snapshot.sizeBytes)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            size="sm"
                            type="button"
                            variant="ghost"
                            onClick={() => handleDownloadRemoteSnapshot(snapshot.key)}
                          >
                            <Download className="size-3.5" />
                            Download
                          </Button>
                          <Button
                            size="sm"
                            type="button"
                            variant="secondary"
                            onClick={() =>
                              setRestoreTarget({
                                kind: "s3",
                                key: snapshot.key,
                                fileName: snapshot.fileName,
                                sizeBytes: snapshot.sizeBytes,
                                lastModified: snapshot.lastModified,
                              })
                            }
                          >
                            <RotateCcw className="size-3.5" />
                            Restore
                          </Button>
                          <Button
                            size="sm"
                            type="button"
                            variant="ghost"
                            disabled={deletingKey === snapshot.key}
                            onClick={() => setPendingDelete(snapshot)}
                          >
                            <Trash2 className="size-3.5 text-destructive" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="border-border/70">
        <CardHeader>
          <div className="flex items-center gap-2">
            <History className="size-4 text-primary" />
            <CardTitle className="text-base">Recent Backup & Restore History</CardTitle>
          </div>
          <CardDescription>
            Execution log of scheduled backups, manual backups, and restore operations.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading && runs.length === 0 ? (
            <p className="text-xs text-muted-foreground">Loading history...</p>
          ) : runs.length === 0 ? (
            <p className="text-xs text-muted-foreground">No backup or restore runs recorded yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Trigger</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Target</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatDateTime(run.createdAt)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {formatTriggerLabel(run.trigger)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={run.status === "success" ? "success" : "danger"}>
                          {run.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="max-w-[240px] truncate font-mono text-xs">
                        {run.objectKey ?? "-"}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        {formatBytes(run.sizeBytes)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs">
                        {formatDuration(run.durationMs)}
                      </TableCell>
                      <TableCell className="max-w-[260px] truncate text-xs text-muted-foreground">
                        {run.errorMessage
                          ? run.errorMessage
                          : run.prunedCount > 0
                            ? `Pruned ${run.prunedCount} old snapshot(s)`
                            : run.attempts > 1
                              ? `Succeeded on attempt ${run.attempts}`
                              : "-"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <BackupRestoreDialog
        target={restoreTarget}
        restoring={isRestoring}
        onClose={() => setRestoreTarget(null)}
        onConfirm={(options) => void handleConfirmRestore(options)}
      />

      <AlertDialog open={Boolean(pendingDelete)} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Remote Snapshot?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes <code className="font-mono text-xs">{pendingDelete?.fileName}</code> from your S3 bucket.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => pendingDelete && void handleDeleteSnapshot(pendingDelete)}
            >
              Delete Snapshot
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
