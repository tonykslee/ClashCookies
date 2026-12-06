import {
  BackupExecutionError,
  createBackupResourceAdmission,
  createAgeEncryptor,
  createB2ObjectStore,
  createCommandRunner,
  createDeploymentLockGuard,
  createPgDumpRunner,
  formatBackupError,
  loadBackupConfig,
  runBackup,
  sendBackupNotification,
  verifyBackupRunnerIntegrity,
} from "../backup/BackupService";
import { resolve } from "node:path";

/** Runs the production backup command using only service-file and public-recipient configuration. */
async function main(): Promise<void> {
  const config = loadBackupConfig();
  const abortController = new AbortController();
  const onSignal = () => abortController.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const commandRunner = createCommandRunner(abortController.signal);
  await verifyBackupRunnerIntegrity(resolve(process.argv[1] ?? ""), config.runnerSha256);
  await runBackup(config, {
    runDump: createPgDumpRunner(config, commandRunner),
    encryptDump: createAgeEncryptor(commandRunner),
    objectStore: createB2ObjectStore(config, commandRunner),
    executionGuard: createDeploymentLockGuard(config),
    admitResources: createBackupResourceAdmission(config),
    isInterrupted: () => abortController.signal.aborted,
    notify: (notification) =>
      sendBackupNotification(notification, config.heartbeatUrl, config.failureAlertUrl, abortController.signal),
  });
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
}

main().catch((error) => {
  console.error(formatBackupError(error));
  process.exitCode = error instanceof BackupExecutionError ? error.exitStatus : 1;
});
