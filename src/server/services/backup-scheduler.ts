import type { AppContext, BackupSchedulerHandle } from "../app-context.js";
import { getNextCronRun } from "../lib/cron.js";
import { getResolvedBackupConfig } from "../repos/backup-repo.js";
import { isBackupOperationInFlight, runBackupToS3 } from "./backup-service.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export function startBackupScheduler(context: AppContext): BackupSchedulerHandle {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext(afterDate: Date = new Date()) {
    clearTimer();
    if (stopped) {
      return;
    }

    const config = getResolvedBackupConfig(context.db, context.bootstrap);
    if (!config.enabled) {
      return;
    }
    if (!config.bucket || !config.accessKeyId || !config.secretAccessKey) {
      return;
    }

    let nextRun: Date;
    try {
      nextRun = getNextCronRun(config.cronExpression, afterDate);
    } catch (error) {
      console.error("Invalid backup cron expression; scheduler paused", error);
      return;
    }

    const delayMs = Math.max(1_000, nextRun.getTime() - Date.now());
    if (delayMs > MAX_TIMEOUT_MS) {
      timer = setTimeout(() => {
        scheduleNext();
      }, MAX_TIMEOUT_MS);
      timer.unref();
      return;
    }

    timer = setTimeout(() => {
      timer = null;
      void executeScheduledTick(nextRun);
    }, delayMs);
    timer.unref();
  }

  async function executeScheduledTick(scheduledTarget: Date) {
    if (stopped) {
      return;
    }

    if (!isBackupOperationInFlight()) {
      try {
        const result = await runBackupToS3(context, "scheduled");
        if (result.run.status === "failed") {
          console.error(`Scheduled backup failed: ${result.run.errorMessage ?? "unknown error"}`);
        }
      } catch (error) {
        console.error("Scheduled backup execution error", error);
      }
    }

    const nextAfter = new Date(Math.max(Date.now(), scheduledTarget.getTime()));
    scheduleNext(nextAfter);
  }

  scheduleNext();

  return {
    reload() {
      scheduleNext();
    },
    stop() {
      stopped = true;
      clearTimer();
    },
  };
}
