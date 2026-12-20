import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

type BackupModule = typeof import("../backup/BackupService");
type SanitizedError = { exitStatus?: unknown };

let formatBackupError: BackupModule["formatBackupError"] | undefined;

function requiredDigest(name: string): string {
  const value = String(process.env[name] ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("backup_runner_integrity");
  return value;
}

/** Verifies reviewed regular files before dynamically loading backup behavior. */
async function verifyInstalledFile(path: string, expectedSha256: string): Promise<void> {
  const fileStats = await lstat(path);
  if (!fileStats.isFile() || fileStats.isSymbolicLink()) throw new Error("backup_runner_integrity");
  const actualSha256 = createHash("sha256").update((await readFile(path)) as unknown as Uint8Array<ArrayBuffer>).digest("hex");
  if (actualSha256 !== expectedSha256) throw new Error("backup_runner_integrity");
}

/** Runs the production backup command using only service-file and public-recipient configuration. */
async function main(): Promise<void> {
  const entryPath = resolve(process.argv[1] ?? "");
  await verifyInstalledFile(entryPath, requiredDigest("BACKUP_RUNNER_SHA256"));
  await verifyInstalledFile(resolve(dirname(entryPath), "../backup/BackupService.js"), requiredDigest("BACKUP_SERVICE_SHA256"));

  const backup = await import("../backup/BackupService");
  formatBackupError = backup.formatBackupError;
  const config = backup.loadBackupConfig();
  const abortController = new AbortController();
  const onSignal = () => abortController.abort();
  const deadlineTimer = setTimeout(() => abortController.abort(), backup.BACKUP_EXECUTION_DEADLINE_MS);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const commandRunner = backup.createCommandRunner(abortController.signal);
  try {
    await backup.runBackup(config, {
      inspectDatabase: backup.createDatabaseIdentityProbe(config, commandRunner),
      runDump: backup.createPgDumpRunner(config, commandRunner),
      encryptDump: backup.createAgeEncryptor(commandRunner),
      objectStore: backup.createB2ObjectStore(config, commandRunner),
      executionGuard: backup.createDeploymentLockGuard(config),
      admitResources: backup.createBackupResourceAdmission(config),
      isInterrupted: () => abortController.signal.aborted,
      notify: (notification) =>
        backup.sendBackupNotification(
          notification,
          config.heartbeatUrl,
          config.failureAlertUrl,
          notification.event === "backup_succeeded" ? abortController.signal : undefined
        ),
    });
  } finally {
    clearTimeout(deadlineTimer);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
  }
}

main().catch((error: unknown) => {
  console.error(formatBackupError?.(error) ?? "[backup] failed code=backup_runner_integrity");
  const exitStatus = (error as SanitizedError)?.exitStatus;
  process.exitCode = Number.isInteger(exitStatus) && Number(exitStatus) >= 0 && Number(exitStatus) <= 255 ? Number(exitStatus) : 1;
});
