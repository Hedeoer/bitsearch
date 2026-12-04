import { useState } from "react";
import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatBytes } from "../../format";

export type RestoreTarget =
  | { kind: "s3"; key: string; fileName: string; sizeBytes: number; lastModified: string }
  | { kind: "upload"; file: File };

type BackupRestoreDialogProps = Readonly<{
  target: RestoreTarget | null;
  restoring: boolean;
  onClose: () => void;
  onConfirm: (options: {
    oldEncryptionKey: string;
    preserveCurrentS3Config: boolean;
  }) => void;
}>;

function RestoreDialogForm(props: Readonly<{
  target: RestoreTarget;
  restoring: boolean;
  onClose: () => void;
  onConfirm: BackupRestoreDialogProps["onConfirm"];
}>) {
  const [oldEncryptionKey, setOldEncryptionKey] = useState("");
  const [preserveCurrentS3Config, setPreserveCurrentS3Config] = useState(true);

  const label = props.target.kind === "s3" ? props.target.fileName : props.target.file.name;
  const sizeBytes = props.target.kind === "s3" ? props.target.sizeBytes : props.target.file.size;

  return (
    <>
      <div className="grid gap-4">
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <p className="font-medium">
                Source: <code className="font-mono">{label}</code> ({formatBytes(sizeBytes)})
              </p>
              <p>
                A local safety snapshot (<code className="font-mono">bitsearch.db.pre-restore-*.bak</code>) is saved automatically before swapping, and your current console login key (<code className="font-mono">ADMIN_AUTH_KEY</code>) will stay unchanged.
              </p>
            </div>
          </div>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="restore-old-key">
            Original <code className="font-mono text-xs">APP_ENCRYPTION_KEY</code> (optional)
          </Label>
          <Input
            id="restore-old-key"
            className="font-mono text-xs"
            type="password"
            autoComplete="off"
            placeholder="Leave blank if this host uses the same APP_ENCRYPTION_KEY"
            value={oldEncryptionKey}
            onChange={(event) => setOldEncryptionKey(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            If restoring from another machine with a different key, enter the old key here — all stored API keys will be decrypted and automatically re-encrypted for this instance.
          </p>
        </div>

        <label className="flex items-start gap-2.5 rounded-lg border border-border/60 p-3 text-xs">
          <Checkbox
            checked={preserveCurrentS3Config}
            onCheckedChange={(checked) => setPreserveCurrentS3Config(Boolean(checked))}
            className="mt-0.5"
          />
          <span className="space-y-0.5">
            <span className="block font-medium text-foreground">
              Keep current S3 backup configuration
            </span>
            <span className="block text-muted-foreground">
              Prevents an older snapshot from overwriting newly rotated S3 credentials on this host.
            </span>
          </span>
        </label>
      </div>

      <DialogFooter>
        <Button
          size="sm"
          type="button"
          variant="secondary"
          disabled={props.restoring}
          onClick={props.onClose}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          type="button"
          variant="destructive"
          disabled={props.restoring}
          onClick={() =>
            props.onConfirm({
              oldEncryptionKey: oldEncryptionKey.trim(),
              preserveCurrentS3Config,
            })
          }
        >
          {props.restoring ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}
          Confirm Restore
        </Button>
      </DialogFooter>
    </>
  );
}

export function BackupRestoreDialog(props: BackupRestoreDialogProps) {
  const target = props.target;
  const targetKey = target
    ? target.kind === "s3"
      ? `s3:${target.key}`
      : `upload:${target.file.name}:${target.file.lastModified}:${target.file.size}`
    : "none";

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && !props.restoring && props.onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="size-4 text-primary" />
            Restore Full Database Backup
          </DialogTitle>
          <DialogDescription>
            This replaces the live BitSearch SQLite database in-place (system settings, provider configs, Tavily/Firecrawl key pools, MCP Bearer token, and request logs).
          </DialogDescription>
        </DialogHeader>

        {target ? (
          <RestoreDialogForm
            key={targetKey}
            target={target}
            restoring={props.restoring}
            onClose={props.onClose}
            onConfirm={props.onConfirm}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
