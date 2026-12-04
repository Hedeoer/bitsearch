import { getEffectiveCookieSecure, readBootstrapConfig } from "./bootstrap.js";
import { createDatabase } from "./db/database.js";
import { createAdminSessionStore } from "./lib/admin-session.js";
import { persistRuntimeSecrets } from "./lib/runtime-secrets.js";
import { startMaintenance } from "./services/maintenance-service.js";
import { startBackupScheduler } from "./services/backup-scheduler.js";
import type { AppContext } from "./app-context.js";
import { createApp } from "./app.js";

async function main() {
  const bootstrap = readBootstrapConfig();
  const db = createDatabase(bootstrap);
  persistRuntimeSecrets(bootstrap.runtimeSecrets);
  const context: AppContext = {
    bootstrap,
    db,
    adminSessions: createAdminSessionStore(
      bootstrap.sessionSecret,
      getEffectiveCookieSecure(bootstrap),
    ),
  };
  startMaintenance(context);
  context.backupScheduler = startBackupScheduler(context);
  const app = createApp(context);

  app.listen(bootstrap.port, bootstrap.host, () => {
    console.log(`BitSearch listening on http://${bootstrap.host}:${bootstrap.port}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
