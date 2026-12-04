import type { Dispatch, SetStateAction } from "react";
import { AlertTriangle } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import type {
  AdminAccessInfo,
  DashboardSummary,
  McpAccessInfo,
  ProviderConfigRecord,
  SystemSettings,
  ToolSurfaceSnapshot,
} from "@shared/contracts";
import { OverviewLatestErrorsPanel } from "../components/OverviewLatestErrorsPanel";
import { MetricOverviewRow } from "../components/OverviewPulsePanel";
import { RequestTrendPanel } from "../components/RequestTrendPanel";
import { StrategyPanel } from "../components/StrategyPanel";
import { formatDateTime } from "../format";
import type { ToastTone } from "../components/Feedback";

type OverviewWorkspaceProps = Readonly<{
  dashboard: DashboardSummary | null;
  loading: boolean;
  adminAccess: AdminAccessInfo;
  onSaveAdminAccess: (authKey: string) => Promise<boolean>;
  mcpAccess: McpAccessInfo;
  onSaveMcpAccess: (token: string) => Promise<boolean>;
  onSaveSystem: () => void;
  onToast: (type: ToastTone, message: string) => void;
  setSystem: Dispatch<SetStateAction<SystemSettings>>;
  system: SystemSettings;
  toolSurface: ToolSurfaceSnapshot;
  providers: ProviderConfigRecord[];
}>;

export function OverviewWorkspace(props: OverviewWorkspaceProps) {
  const backupAlert = props.dashboard?.backupAlert;
  const showBackupFailureAlert = Boolean(
    backupAlert?.enabled && backupAlert.lastScheduledStatus === "failed",
  );

  return (
    <div className="grid gap-5">
      {showBackupFailureAlert && backupAlert ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 space-y-0.5">
              <p className="font-semibold">
                Scheduled S3 backup failed ({formatDateTime(backupAlert.lastScheduledAt)})
              </p>
              <p className="truncate font-mono">
                {backupAlert.lastScheduledError ?? "Unknown backup error"}
                {backupAlert.lastSuccessAt
                  ? ` · Last success: ${formatDateTime(backupAlert.lastSuccessAt)}`
                  : ""}
              </p>
            </div>
          </div>
          <Button asChild size="sm" variant="outline">
            <Link to="/backups">Open Backups</Link>
          </Button>
        </div>
      ) : null}
      <MetricOverviewRow
        dashboard={props.dashboard}
        loading={props.loading}
        providers={props.providers}
        system={props.system}
        toolSurface={props.toolSurface}
      />
      <RequestTrendPanel loading={props.loading} trend={props.dashboard?.trend} />
      <div className="grid items-start gap-5 2xl:grid-cols-[minmax(0,1.45fr)_minmax(360px,0.92fr)]">
        <OverviewLatestErrorsPanel
          errors={props.dashboard?.latestErrors ?? []}
          failedCount24h={props.dashboard?.delivery24h.failed ?? 0}
        />
        <StrategyPanel
          loading={props.loading}
          adminAccess={props.adminAccess}
          onSaveAdminAccess={props.onSaveAdminAccess}
          mcpAccess={props.mcpAccess}
          onSaveMcpAccess={props.onSaveMcpAccess}
          system={props.system}
          onToast={props.onToast}
          setSystem={props.setSystem}
          onSave={props.onSaveSystem}
          toolSurface={props.toolSurface}
        />
      </div>
    </div>
  );
}
