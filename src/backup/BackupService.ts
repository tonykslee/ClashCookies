import { createHash, randomBytes } from "node:crypto";
import { createReadStream, fstatSync, readlinkSync } from "node:fs";
import { lstat, mkdtemp, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { request } from "node:https";
import { basename, dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";

export const BACKUP_RETENTION_DAYS = {
  daily: 14,
  weekly: 56,
  monthly: 186,
} as const;

const BACKUP_RETENTION_SAFETY_MS = 60 * 60 * 1000;
const MEBIBYTE = 1024 * 1024;
const GIBIBYTE = 1024 * MEBIBYTE;
const HISTORICAL_BACKUP_PEAK_BYTES = Math.ceil(234.7 * MEBIBYTE);
const PRODUCTION_MEMORY_RESERVE_BYTES = 100 * MEBIBYTE;
const BACKUP_MEMORY_MAX_BYTES = 256 * MEBIBYTE;
export const BACKUP_EXECUTION_DEADLINE_MS = 14 * 60 * 1000;
const COMMAND_TERMINATION_GRACE_MS = 5_000;
const LOCK_CHILD_DESCRIPTOR_FD = 3;
const ATTEMPT_DIRECTORY_PREFIX = ".clashcookies-backup-attempt-v1-";
const ATTEMPT_MARKER_FILE = ".clashcookies-backup-attempt-owner";
const ATTEMPT_MARKER_MAX_BYTES = 256;
const BACKUP_CHECKSUM_HIGH_WATER_MARK_BYTES = 64 * 1024;

/**
 * Admission requires the historical 234.7 MiB peak plus a separate 100 MiB
 * production reserve. The service cgroup cap is independently bounded below
 * that admission threshold while remaining above the observed peak.
 */
export const BACKUP_RESOURCE_THRESHOLDS = {
  historicalPeakBytes: HISTORICAL_BACKUP_PEAK_BYTES,
  productionReserveBytes: PRODUCTION_MEMORY_RESERVE_BYTES,
  minimumAvailableBytes: HISTORICAL_BACKUP_PEAK_BYTES + PRODUCTION_MEMORY_RESERVE_BYTES,
  memoryMaxBytes: BACKUP_MEMORY_MAX_BYTES,
  minimumSwapFreeBytes: 64 * MEBIBYTE,
  maximumMemoryPsiSomeAvg10: 1,
  maximumMemoryPsiFullAvg10: 0.1,
  minimumDiskFreeBytes: GIBIBYTE,
  minimumInodeFree: 10_000,
  maximumExecutionAttempts: 3,
} as const;

export type RetentionClass = keyof typeof BACKUP_RETENTION_DAYS;

export type BackupConfig = {
  databaseService: string;
  pgDumpPath: string;
  psqlPath: string;
  pgServiceFile: string;
  pgPassFile: string;
  stagingDirectory: string;
  b2Bucket: string;
  b2Endpoint: string;
  b2Region: string;
  b2Prefix: string;
  ageRecipients: string[];
  weeklyUtcDay: number;
  monthlyUtcDay: number;
  maxAttempts: number;
  executionAttempts: number;
  deploymentLockFile: string;
  deploymentLockOwnerUid: number;
  runnerSha256: string;
  serviceSha256: string;
  successReceiptPath?: string;
  heartbeatUrl?: string;
  failureAlertUrl?: string;
};

export type CommandResult = {
  stdout: string;
  stderr: string;
};

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }
) => Promise<CommandResult>;

export type PutObjectInput = {
  bodyPath: string;
  key: string;
  metadata: Record<string, string>;
  retainUntil: Date;
};

export type HeadObject = {
  contentLength: number;
  metadata: Record<string, string | undefined>;
};

export type ObjectRetention = {
  mode: string;
  retainUntil: Date;
};

export type ObjectStore = {
  headObject: (key: string) => Promise<HeadObject | null>;
  getObjectRetention: (key: string) => Promise<ObjectRetention>;
  putObject: (input: PutObjectInput) => Promise<void>;
};

export type BackupNotification = {
  backupId: string;
  event: "backup_deferred" | "backup_failed" | "backup_succeeded";
  objectCount?: number;
  reason?: BackupDeferralReason;
};

export type BackupDeferralReason =
  | "deployment_busy"
  | "lock_descriptor_invalid"
  | "lock_lost"
  | "interrupted_artifact"
  | "resource_admission"
  | "retry_exhausted";

export type BackupResourceSnapshot = {
  availableMemoryBytes: number;
  freeSwapBytes: number;
  memoryPsiSomeAvg10: number;
  memoryPsiFullAvg10: number;
  diskFreeBytes: number;
  inodeFree: number;
};

export type BackupLockLease = {
  assertHeld: () => void;
  release: () => Promise<void>;
};

export type BackupExecutionGuard = {
  acquire: () => Promise<BackupLockLease>;
};

export type BackupDependencies = {
  runDump: (outputPath: string) => Promise<void>;
  inspectDatabase: () => Promise<string>;
  encryptDump: (inputPath: string, outputPath: string, recipients: string[]) => Promise<void>;
  objectStore: ObjectStore;
  now?: () => Date;
  randomId?: () => string;
  sleep?: (milliseconds: number) => Promise<void>;
  notify?: (notification: BackupNotification) => Promise<void>;
  executionGuard?: BackupExecutionGuard;
  admitResources?: () => Promise<void>;
  isInterrupted?: () => boolean;
  logger?: Pick<Console, "error" | "log">;
  writeSuccessReceipt?: (result: BackupResult) => Promise<void>;
};

export type BackupObject = {
  key: string;
  retentionClass: RetentionClass;
  retainUntil: string;
  sha256: string;
  bytes: number;
};

export type BackupResult = {
  backupId: string;
  createdAt: string;
  bytes: number;
  sha256: string;
  databaseIdentitySha256: string;
  objects: BackupObject[];
};

type BackupSuccessReceipt = {
  contract: "clashcookies.backup-success-receipt";
  version: 1;
  receiptId: string;
  completedAt: string;
  invocationId?: string;
  backupId: string;
  createdAt: string;
  bytes: number;
  sha256: string;
  databaseIdentitySha256: string;
  objects: Array<{ key: string; retentionClass: RetentionClass; bytes: number; sha256: string }>;
};

/** Atomically publishes bounded non-secret evidence after every protected object was verified. */
async function writeBackupSuccessReceipt(path: string, result: BackupResult, completedAt: Date): Promise<void> {
  if (!path.startsWith("/")) throw new Error("backup_success_receipt_path_invalid");
  if (!/^[0-9]{8}T[0-9]{9}Z-[A-Za-z0-9._-]+$/.test(result.backupId) || !Number.isSafeInteger(result.bytes) || result.bytes <= 0 || !/^[a-f0-9]{64}$/.test(result.sha256) || !/^[a-f0-9]{64}$/.test(result.databaseIdentitySha256) || result.objects.length < 1 || result.objects.length > 3) {
    throw new Error("backup_success_receipt_evidence_invalid");
  }
  const createdAt = new Date(result.createdAt);
  if (!Number.isFinite(createdAt.getTime()) || createdAt > completedAt) throw new Error("backup_success_receipt_timestamp_invalid");
  const classes = new Set<RetentionClass>();
  for (const object of result.objects) {
    const datePath = result.backupId.slice(0, 8).replace(/(\d{4})(\d{2})(\d{2})/, "$1/$2/$3");
    if (!(["daily", "weekly", "monthly"] as string[]).includes(object.retentionClass) || classes.has(object.retentionClass) || object.bytes !== result.bytes || object.sha256 !== result.sha256 || object.key !== `clashcookies-prod/${object.retentionClass}/${datePath}/clashcookies-prod-${result.backupId}.dump.age`) {
      throw new Error("backup_success_receipt_object_invalid");
    }
    classes.add(object.retentionClass);
  }
  if (!classes.has("daily")) throw new Error("backup_success_receipt_daily_object_missing");
  const invocationId = process.env.INVOCATION_ID || undefined;
  if (invocationId !== undefined && !/^[a-f0-9]{32}$/.test(invocationId)) throw new Error("backup_success_receipt_invocation_invalid");
  const receipt: BackupSuccessReceipt = {
    contract: "clashcookies.backup-success-receipt",
    version: 1,
    receiptId: randomBytes(16).toString("hex"),
    completedAt: completedAt.toISOString(),
    ...(invocationId ? { invocationId } : {}),
    backupId: result.backupId,
    createdAt: result.createdAt,
    bytes: result.bytes,
    sha256: result.sha256,
    databaseIdentitySha256: result.databaseIdentitySha256,
    objects: result.objects.map(({ key, retentionClass, bytes, sha256 }) => ({ key, retentionClass, bytes, sha256 })),
  };
  const serialized = `${JSON.stringify(receipt)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > 4096) throw new Error("backup_success_receipt_too_large");
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(temporary, "wx", 0o640);
    await file.writeFile(serialized, "utf8");
    await file.chmod(0o640);
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (file) await file.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

type BackupStage = "database_dump" | "age_encryption" | "daily_object" | "weekly_object" | "monthly_object" | "success_notification";
type BackupError = Error & {
  code?: string;
  stderr?: string;
  exitStatus?: number;
  stage?: BackupStage;
};

const ALLOWED_ERROR_CODES = [
  "backup_cleanup_failed",
  "backup_command_failed",
  "backup_deferred",
  "backup_interrupted",
  "database_identity_changed",
  "database_identity_invalid",
  "backup_object_retention_invalid",
  "backup_runner_integrity",
] as const;

export class BackupExecutionError extends Error {
  readonly code: (typeof ALLOWED_ERROR_CODES)[number];
  readonly reason?: BackupDeferralReason;
  readonly retryable: boolean;
  readonly exitStatus: number;

  constructor(
    code: (typeof ALLOWED_ERROR_CODES)[number],
    options: { reason?: BackupDeferralReason; retryable?: boolean; exitStatus?: number } = {}
  ) {
    super(code);
    this.name = "BackupExecutionError";
    this.code = code;
    this.reason = options.reason;
    this.retryable = options.retryable ?? false;
    this.exitStatus = options.exitStatus ?? 1;
  }
}

/**
 * Journald is persistent: never log arbitrary exception text or subprocess stderr.
 * Only explicitly known fields/categories can cross this diagnostic boundary.
 */
export function formatBackupError(error: unknown): string {
  const details = error !== null && typeof error === "object" ? error as Partial<BackupError> : {};
  const stages: readonly string[] = [
    "database_dump", "age_encryption", "daily_object", "weekly_object", "monthly_object", "success_notification",
  ];
  const codes: readonly string[] = ALLOWED_ERROR_CODES;
  const parts = ["[backup] failed"];
  if (typeof details.stage === "string" && stages.includes(details.stage)) parts.push(`stage=${details.stage}`);
  if (typeof details.code === "string" && codes.includes(details.code)) parts.push(`code=${details.code}`);
  if (Number.isInteger(details.exitStatus) && details.exitStatus! >= 0 && details.exitStatus! <= 255) {
    parts.push(`exit_status=${details.exitStatus}`);
  }
  return parts.join(" ");
}

function requiredValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = String(env[name] ?? "").trim();
  if (!value) throw new Error(`Missing required backup setting: ${name}`);
  return value;
}

function parseDay(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isInteger(value) || value < 0 || value > 6) {
    throw new Error(`${name} must be an integer from 0 through 6`);
  }
  return value;
}

function parseCalendarDay(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isInteger(value) || value < 1 || value > 31) {
    throw new Error(`${name} must be an integer from 1 through 31`);
  }
  return value;
}

function parsePositiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

/** Loads backup configuration without accepting a database URL that could leak in process arguments. */
export function loadBackupConfig(env: NodeJS.ProcessEnv = process.env): BackupConfig {
  const ageRecipients = [
    requiredValue(env, "BACKUP_AGE_RECIPIENT_PRIMARY"),
    requiredValue(env, "BACKUP_AGE_RECIPIENT_EMERGENCY"),
  ];
  const prefix = requiredValue(env, "BACKUP_B2_PREFIX").replace(/^\/+|\/+$/g, "");
  if (!prefix) throw new Error("BACKUP_B2_PREFIX must not be empty");
  const runnerSha256 = requiredValue(env, "BACKUP_RUNNER_SHA256").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(runnerSha256)) throw new Error("BACKUP_RUNNER_SHA256 must be a 64-character SHA-256 digest");
  const serviceSha256 = requiredValue(env, "BACKUP_SERVICE_SHA256").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(serviceSha256)) throw new Error("BACKUP_SERVICE_SHA256 must be a 64-character SHA-256 digest");
  const deploymentLockFile = requiredValue(env, "BACKUP_DEPLOYMENT_LOCK_FILE");
  if (!deploymentLockFile.startsWith("/")) throw new Error("BACKUP_DEPLOYMENT_LOCK_FILE must be absolute");
  const deploymentLockOwnerUid = parsePositiveInteger(env, "BACKUP_DEPLOYMENT_LOCK_OWNER_UID", 0);

  return {
    databaseService: requiredValue(env, "BACKUP_DATABASE_SERVICE"),
    pgDumpPath: requiredValue(env, "BACKUP_PG_DUMP_PATH"),
    psqlPath: requiredValue(env, "BACKUP_PSQL_PATH"),
    pgServiceFile: requiredValue(env, "BACKUP_PG_SERVICEFILE"),
    pgPassFile: requiredValue(env, "BACKUP_PGPASSFILE"),
    stagingDirectory: requiredValue(env, "BACKUP_STAGING_DIR"),
    b2Bucket: requiredValue(env, "BACKUP_B2_BUCKET"),
    b2Endpoint: requiredValue(env, "BACKUP_B2_ENDPOINT"),
    b2Region: requiredValue(env, "AWS_DEFAULT_REGION"),
    b2Prefix: prefix,
    ageRecipients,
    weeklyUtcDay: parseDay(env, "BACKUP_WEEKLY_UTC_DAY", 0),
    monthlyUtcDay: parseCalendarDay(env, "BACKUP_MONTHLY_UTC_DAY", 1),
    maxAttempts: parsePositiveInteger(env, "BACKUP_MAX_ATTEMPTS", 3),
    executionAttempts: Math.min(
      parsePositiveInteger(env, "BACKUP_EXECUTION_ATTEMPTS", BACKUP_RESOURCE_THRESHOLDS.maximumExecutionAttempts),
      BACKUP_RESOURCE_THRESHOLDS.maximumExecutionAttempts
    ),
    deploymentLockFile,
    deploymentLockOwnerUid,
    runnerSha256,
    serviceSha256,
    successReceiptPath: "/var/lib/clashcookies-backup-receipts/deploy-success.json",
    heartbeatUrl: env.BACKUP_HEARTBEAT_URL?.trim() || undefined,
    failureAlertUrl: env.BACKUP_FAILURE_ALERT_URL?.trim() || undefined,
  };
}

function deferredError(reason: BackupDeferralReason, retryable = true): BackupExecutionError {
  return new BackupExecutionError("backup_deferred", { reason, retryable, exitStatus: 75 });
}

function parseMemoryValue(text: string, key: string): number {
  const match = text.match(new RegExp(`^${key}:[ \\t]+([0-9]+) kB$`, "m"));
  if (!match) throw deferredError("resource_admission", false);
  const value = Number(match[1]) * 1024;
  if (!Number.isSafeInteger(value)) throw deferredError("resource_admission", false);
  return value;
}

function parsePressureValue(text: string, category: "some" | "full"): number {
  const match = text.match(new RegExp(`^${category} .*\\bavg10=([0-9]+(?:\\.[0-9]+)?)`, "m"));
  const value = Number(match?.[1]);
  if (!Number.isFinite(value)) throw deferredError("resource_admission", false);
  return value;
}

export function assertBackupResourceAdmission(snapshot: BackupResourceSnapshot): void {
  const byteAndCountValues = [
    snapshot.availableMemoryBytes,
    snapshot.freeSwapBytes,
    snapshot.diskFreeBytes,
    snapshot.inodeFree,
  ];
  const pressureValues = [snapshot.memoryPsiSomeAvg10, snapshot.memoryPsiFullAvg10];
  if (
    !byteAndCountValues.every((value) => Number.isSafeInteger(value) && value >= 0) ||
    !pressureValues.every((value) => Number.isFinite(value) && value >= 0)
  ) {
    throw deferredError("resource_admission", false);
  }
  if (
    snapshot.availableMemoryBytes < BACKUP_RESOURCE_THRESHOLDS.minimumAvailableBytes ||
    snapshot.freeSwapBytes < BACKUP_RESOURCE_THRESHOLDS.minimumSwapFreeBytes ||
    snapshot.memoryPsiSomeAvg10 > BACKUP_RESOURCE_THRESHOLDS.maximumMemoryPsiSomeAvg10 ||
    snapshot.memoryPsiFullAvg10 > BACKUP_RESOURCE_THRESHOLDS.maximumMemoryPsiFullAvg10 ||
    snapshot.diskFreeBytes < BACKUP_RESOURCE_THRESHOLDS.minimumDiskFreeBytes ||
    snapshot.inodeFree < BACKUP_RESOURCE_THRESHOLDS.minimumInodeFree
  ) {
    throw deferredError("resource_admission");
  }
}

export async function readBackupResourceSnapshot(stagingDirectory: string): Promise<BackupResourceSnapshot> {
  const stagingStats = await lstat(stagingDirectory);
  if (!stagingStats.isDirectory() || stagingStats.isSymbolicLink()) {
    throw deferredError("resource_admission", false);
  }
  const [memoryInfo, pressureInfo, filesystem] = await Promise.all([
    readFile("/proc/meminfo", "utf8"),
    readFile("/proc/pressure/memory", "utf8"),
    statfs(stagingDirectory),
  ]);
  const snapshot = {
    availableMemoryBytes: parseMemoryValue(memoryInfo, "MemAvailable"),
    freeSwapBytes: parseMemoryValue(memoryInfo, "SwapFree"),
    memoryPsiSomeAvg10: parsePressureValue(pressureInfo, "some"),
    memoryPsiFullAvg10: parsePressureValue(pressureInfo, "full"),
    diskFreeBytes: Number(filesystem.bavail) * Number(filesystem.bsize),
    inodeFree: Number(filesystem.ffree),
  } satisfies BackupResourceSnapshot;
  if (
    ![
      snapshot.availableMemoryBytes,
      snapshot.freeSwapBytes,
      snapshot.diskFreeBytes,
      snapshot.inodeFree,
    ].every((value) => Number.isSafeInteger(value)) ||
    ![snapshot.memoryPsiSomeAvg10, snapshot.memoryPsiFullAvg10].every((value) => Number.isFinite(value) && value >= 0)
  ) {
    throw deferredError("resource_admission", false);
  }
  return snapshot;
}

export function createBackupResourceAdmission(config: BackupConfig): () => Promise<void> {
  return async () => assertBackupResourceAdmission(await readBackupResourceSnapshot(config.stagingDirectory));
}

type BackupAttemptIdentity = {
  attemptPath: string;
  directoryDev: number;
  directoryIno: number;
  markerPath: string;
  markerDev: number;
  markerIno: number;
  markerContents: string;
  ownerUid?: number;
};

function getCurrentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function isSameOwnedIdentity(actual: { dev: number; ino: number; uid?: number }, expected: { dev: number; ino: number; uid?: number }): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino && (expected.uid === undefined || actual.uid === expected.uid);
}

function isValidAttemptMarker(contents: string): boolean {
  return /^clashcookies-backup-attempt-v1\npid=[1-9][0-9]*\nbackup_id=[A-Za-z0-9._-]+\ntoken=[a-f0-9]{32}\n$/.test(contents);
}

async function readAttemptMarker(markerPath: string, ownerUid: number | undefined): Promise<{ contents: string; dev: number; ino: number }> {
  const markerStats = await lstat(markerPath);
  if (
    !markerStats.isFile() ||
    markerStats.isSymbolicLink() ||
    markerStats.size > ATTEMPT_MARKER_MAX_BYTES ||
    (ownerUid !== undefined && markerStats.uid !== ownerUid)
  ) {
    throw deferredError("interrupted_artifact", false);
  }
  const contents = await readFile(markerPath, "utf8");
  if (!isValidAttemptMarker(contents)) throw deferredError("interrupted_artifact", false);
  return { contents, dev: markerStats.dev, ino: markerStats.ino };
}

/** Fails closed on only the new, positively identified attempt format. Other staging entries remain untouched. */
async function assertNoInterruptedBackupArtifacts(stagingDirectory: string): Promise<void> {
  const ownerUid = getCurrentUid();
  let entries;
  try {
    const stagingStats = await lstat(stagingDirectory);
    if (!stagingStats.isDirectory() || stagingStats.isSymbolicLink()) throw deferredError("interrupted_artifact", false);
    entries = await readdir(stagingDirectory, { withFileTypes: true });
  } catch (error) {
    if (error instanceof BackupExecutionError) throw error;
    throw deferredError("interrupted_artifact", false);
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(ATTEMPT_DIRECTORY_PREFIX)) continue;
    const attemptPath = join(stagingDirectory, entry.name);
    let attemptStats;
    try {
      attemptStats = await lstat(attemptPath);
    } catch {
      throw deferredError("interrupted_artifact", false);
    }
    if (!attemptStats.isDirectory() || attemptStats.isSymbolicLink() || (ownerUid !== undefined && attemptStats.uid !== ownerUid)) {
      throw deferredError("interrupted_artifact", false);
    }
    try {
      await readAttemptMarker(join(attemptPath, ATTEMPT_MARKER_FILE), ownerUid);
    } catch (error) {
      if (error instanceof BackupExecutionError) throw error;
      throw deferredError("interrupted_artifact", false);
    }
    throw deferredError("interrupted_artifact", false);
  }
}

type LockCoordinatorOptions = {
  descriptorFd?: number;
  environment?: NodeJS.ProcessEnv;
  flockPath?: string;
};

function validateDeploymentLockDescriptor(config: BackupConfig, options: Required<LockCoordinatorOptions>): number {
  const fdCount = options.environment.LISTEN_FDS;
  const fdNames = options.environment.LISTEN_FDNAMES?.split(":") ?? [];
  if (fdCount !== "1" || fdNames.length !== 1 || fdNames[0] !== "fb027-deploy-lock") {
    throw deferredError("lock_descriptor_invalid", false);
  }
  if (!config.deploymentLockFile.startsWith("/")) {
    throw deferredError("lock_descriptor_invalid", false);
  }
  const descriptorPath = `/proc/self/fd/${options.descriptorFd}`;
  let actualPath: string;
  try {
    actualPath = readlinkSync(descriptorPath);
  } catch {
    throw deferredError("lock_descriptor_invalid", false);
  }
  if (actualPath !== config.deploymentLockFile) {
    throw deferredError("lock_descriptor_invalid", false);
  }
  try {
    const descriptorStats = fstatSync(options.descriptorFd);
    if (
      !descriptorStats.isFile() ||
      descriptorStats.nlink !== 1 ||
      (descriptorStats.mode & 0o077) !== 0 ||
      descriptorStats.uid !== config.deploymentLockOwnerUid
    ) {
      throw deferredError("lock_descriptor_invalid", false);
    }
  } catch (error) {
    if (error instanceof BackupExecutionError) throw error;
    throw deferredError("lock_descriptor_invalid", false);
  }
  return options.descriptorFd;
}

/** Uses systemd OpenFile's read-only descriptor and the canonical shared lock. */
export function createDeploymentLockGuard(
  config: BackupConfig,
  suppliedOptions: LockCoordinatorOptions = {}
): BackupExecutionGuard {
  const options: Required<LockCoordinatorOptions> = {
    descriptorFd: suppliedOptions.descriptorFd ?? 3,
    environment: suppliedOptions.environment ?? process.env,
    flockPath: suppliedOptions.flockPath ?? "/usr/bin/flock",
  };
  return {
    acquire: async () => {
      const descriptorFd = validateDeploymentLockDescriptor(config, options);
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          `if "$1" -n -s ${LOCK_CHILD_DESCRIPTOR_FD}; then printf 'ready:%s:%s\\n' "$$" "$0"; IFS= read -r _; "$1" -u ${LOCK_CHILD_DESCRIPTOR_FD}; else exit $?; fi`,
          "clashcookies-lock",
          options.flockPath,
        ],
        {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          stdio: ["pipe", "pipe", "ignore", descriptorFd],
          windowsHide: true,
        }
      );
      const childPid = child.pid;
      if (typeof childPid !== "number" || !Number.isInteger(childPid) || childPid <= 0) {
        throw deferredError("lock_descriptor_invalid", false);
      }
      let ready = false;
      let released = false;
      let releaseRequested = false;
      let unexpectedlyExited = false;
      let readyBuffer = "";
      let timedOut = false;
      const acquireExitCode = await new Promise<number>((resolvePromise) => {
        const timeout = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, 5_000);
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          readyBuffer += chunk;
          const readyMatch = readyBuffer.match(/ready:([0-9]+):clashcookies-lock\n/);
          if (!timedOut && !ready && readyMatch && Number(readyMatch[1]) === childPid) {
            ready = true;
            clearTimeout(timeout);
            resolvePromise(0);
          }
        });
        child.once("error", () => {
          clearTimeout(timeout);
          if (ready) unexpectedlyExited = true;
        });
        child.once("close", (exitCode: number | null) => {
          clearTimeout(timeout);
          if (!ready) {
            resolvePromise(timedOut ? 124 : exitCode === 0 ? 255 : exitCode ?? 255);
          } else if (!releaseRequested) {
            unexpectedlyExited = true;
          }
        });
      });
      if (acquireExitCode !== 0) {
        throw deferredError(acquireExitCode === 1 ? "deployment_busy" : "lock_descriptor_invalid", acquireExitCode === 1);
      }
      return {
        assertHeld: () => {
          if (released || unexpectedlyExited) throw deferredError("lock_lost", false);
          validateDeploymentLockDescriptor(config, options);
        },
        release: async () => {
          if (released) return;
          if (unexpectedlyExited) throw deferredError("lock_lost", false);
          releaseRequested = true;
          child.stdin?.end("\n");
          const releaseExitCode = await new Promise<number>((resolvePromise) => {
            let escalated = false;
            let escalationTimer: NodeJS.Timeout | undefined;
            const timeout = setTimeout(() => {
              escalated = true;
              child.kill("SIGTERM");
              escalationTimer = setTimeout(() => child.kill("SIGKILL"), COMMAND_TERMINATION_GRACE_MS);
            }, COMMAND_TERMINATION_GRACE_MS);
            child.once("close", (exitCode: number | null) => {
              clearTimeout(timeout);
              if (escalationTimer) clearTimeout(escalationTimer);
              resolvePromise(escalated ? 124 : exitCode ?? 255);
            });
          });
          if (releaseExitCode !== 0) throw deferredError("lock_lost", false);
          released = true;
        },
      } satisfies BackupLockLease;
    },
  };
}

export async function verifyBackupRunnerIntegrity(runnerPath: string, expectedSha256: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) {
    throw new BackupExecutionError("backup_runner_integrity", { exitStatus: 78 });
  }
  const runnerStats = await lstat(runnerPath);
  if (!runnerStats.isFile() || runnerStats.isSymbolicLink()) {
    throw new BackupExecutionError("backup_runner_integrity", { exitStatus: 78 });
  }
  const runnerContents = await readFile(runnerPath);
  const actualSha256 = createHash("sha256").update(runnerContents as unknown as Uint8Array<ArrayBuffer>).digest("hex");
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    throw new BackupExecutionError("backup_runner_integrity", { exitStatus: 78 });
  }
}

/** Creates a child-process runner that never logs command arguments or environment values. */
export function createCommandRunner(signal?: AbortSignal): CommandRunner {
  return (command, args, options = {}) =>
    new Promise((resolvePromise, reject) => {
      const activeSignal = options.signal ?? signal;
      const child = spawn(command, args, {
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let closed = false;
      let terminationTimer: NodeJS.Timeout | undefined;
      const terminate = () => {
        if (closed) return;
        child.kill("SIGTERM");
        terminationTimer = setTimeout(() => {
          if (!closed) child.kill("SIGKILL");
        }, COMMAND_TERMINATION_GRACE_MS);
      };
      if (activeSignal?.aborted) terminate();
      else activeSignal?.addEventListener("abort", terminate, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("close", (exitCode) => {
        closed = true;
        if (terminationTimer) clearTimeout(terminationTimer);
        activeSignal?.removeEventListener("abort", terminate);
        if (exitCode === 0) {
          resolvePromise({ stdout, stderr });
          return;
        }
        const error = new Error(`${command} exited with status ${exitCode}`) as BackupError;
        error.code = "backup_command_failed";
        error.exitStatus = exitCode ?? undefined;
        error.stderr = stderr;
        reject(error);
      });
      child.on("error", (error) => {
        // Wait for close so callers never begin cleanup while this child is alive.
        if (!child.pid) reject(error);
      });
    });
}

/** Runs PostgreSQL 17 pg_dump through a service file and a read-only transaction guard. */
function assertPostgres17DumpVersion(versionOutput: string): void {
  const match = versionOutput.match(/PostgreSQL\)?\s+(\d+)(?:\.\d+)?/i);
  if (!match || Number(match[1]) !== 17) {
    throw new Error("Configured pg_dump must be PostgreSQL 17");
  }
}

export function createPgDumpRunner(
  config: BackupConfig,
  commandRunner: CommandRunner = createCommandRunner()
): (outputPath: string) => Promise<void> {
  return async (outputPath) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      PGSERVICE: config.databaseService,
      PGSERVICEFILE: config.pgServiceFile,
      PGPASSFILE: config.pgPassFile,
      PGOPTIONS: "-c default_transaction_read_only=on",
    };
    const version = await commandRunner(config.pgDumpPath, ["--version"], { env });
    assertPostgres17DumpVersion(`${version.stdout}\n${version.stderr}`);
    await commandRunner(
      config.pgDumpPath,
      ["--format=custom", "--no-password", "--file", outputPath, "--dbname", `service=${config.databaseService}`],
      { env }
    );
  };
}

/** Hashes the effective server/database tuple observed by the exact backup service connection. */
export function createDatabaseIdentityProbe(config: BackupConfig, commandRunner: CommandRunner = createCommandRunner()): () => Promise<string> {
  return async () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, PGSERVICE: config.databaseService, PGSERVICEFILE: config.pgServiceFile, PGPASSFILE: config.pgPassFile, PGOPTIONS: "-c default_transaction_read_only=on" };
    const sql = "SELECT json_build_object('database', current_database(), 'schema', current_schema(), 'server_address', COALESCE(inet_server_addr()::text, ''), 'server_port', COALESCE(inet_server_port(), 0), 'server_version', current_setting('server_version_num'))::text";
    const result = await commandRunner(config.psqlPath, ["-X", "-A", "-t", "-w", "-v", "ON_ERROR_STOP=1", "-c", sql, "service=" + config.databaseService], { env });
    let value: unknown;
    try { value = JSON.parse(result.stdout.trim()); } catch { throw new BackupExecutionError("database_identity_invalid", { exitStatus: 78 }); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new BackupExecutionError("database_identity_invalid", { exitStatus: 78 });
    const row = value as Record<string, unknown>;
    if (typeof row.database !== "string" || !row.database || typeof row.schema !== "string" || !row.schema || typeof row.server_address !== "string" || !row.server_address || !Number.isInteger(row.server_port) || Number(row.server_port) < 1 || typeof row.server_version !== "string" || !row.server_version) throw new BackupExecutionError("database_identity_invalid", { exitStatus: 78 });
    // Match Python's compact, sorted, ensure_ascii JSON in database_observation_identity.
    const identity = JSON.stringify({ database: row.database, schema: row.schema, server_address: row.server_address, server_port: row.server_port, server_version: row.server_version })
      .replace(/[\u007f-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
    return createHash("sha256").update(identity).digest("hex");
  };
}

/** Encrypts a completed dump with both the primary and emergency public recipients. */
export function createAgeEncryptor(
  commandRunner: CommandRunner = createCommandRunner()
): (inputPath: string, outputPath: string, recipients: string[]) => Promise<void> {
  return async (inputPath, outputPath, recipients) => {
    const args = recipients.flatMap((recipient) => ["--recipient", recipient]);
    await commandRunner("age", [...args, "--output", outputPath, inputPath], {
      env: { PATH: process.env.PATH },
    });
  };
}

/** Creates an AWS CLI-backed B2 object store using explicit Object Lock retention. */
export function createB2ObjectStore(
  config: BackupConfig,
  commandRunner: CommandRunner = createCommandRunner()
): ObjectStore {
  const commonArgs = ["--endpoint-url", config.b2Endpoint, "--no-cli-pager"];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_DEFAULT_REGION: config.b2Region,
    AWS_EC2_METADATA_DISABLED: "true",
  };

  return {
    async putObject(input) {
      await commandRunner(
        "aws",
        [
          "s3api",
          "put-object",
          "--bucket",
          config.b2Bucket,
          "--key",
          input.key,
          "--body",
          input.bodyPath,
          "--object-lock-mode",
          "GOVERNANCE",
          "--object-lock-retain-until-date",
          input.retainUntil.toISOString(),
          "--metadata",
          Object.entries(input.metadata)
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
          ...commonArgs,
        ],
        { env }
      );
    },
    async headObject(key) {
      try {
        const result = await commandRunner(
          "aws",
          ["s3api", "head-object", "--bucket", config.b2Bucket, "--key", key, ...commonArgs],
          { env }
        );
        const parsed = JSON.parse(result.stdout) as {
          ContentLength?: number;
          Metadata?: Record<string, string>;
        };
        return {
          contentLength: Number(parsed.ContentLength ?? 0),
          metadata: parsed.Metadata ?? {},
        };
      } catch (error) {
        const commandError = error as BackupError;
        if (commandError.stderr && /(404|not found|nosuchkey|no such key)/i.test(commandError.stderr)) {
          return null;
        }
        throw error;
      }
    },
    async getObjectRetention(key) {
      const result = await commandRunner(
        "aws",
        ["s3api", "get-object-retention", "--bucket", config.b2Bucket, "--key", key, ...commonArgs],
        { env }
      );
      const parsed = JSON.parse(result.stdout) as {
        Retention?: { Mode?: string; RetainUntilDate?: string };
      };
      if (!parsed.Retention?.Mode || !parsed.Retention.RetainUntilDate) {
        throw new Error("B2 object is missing Object Lock retention metadata");
      }
      const retainUntil = new Date(parsed.Retention.RetainUntilDate);
      if (!Number.isFinite(retainUntil.getTime())) {
        const error = new Error("B2 returned an invalid retention timestamp") as BackupError;
        error.code = "backup_object_retention_invalid";
        throw error;
      }
      return {
        mode: parsed.Retention.Mode,
        retainUntil,
      };
    },
  };
}

/** Computes a SHA-256 checksum with a bounded read buffer and caller-owned continuation guard. */
export async function sha256File(filePath: string, assertCanContinue: () => void = () => undefined): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath, { highWaterMark: BACKUP_CHECKSUM_HIGH_WATER_MARK_BYTES });
  const streamClosed = finished(stream).catch(() => undefined);
  try {
    assertCanContinue();
    for await (const chunk of stream) {
      assertCanContinue();
      hash.update(chunk);
    }
    assertCanContinue();
    return hash.digest("hex");
  } finally {
    stream.destroy();
    await streamClosed;
  }
}

/** Produces a filesystem-safe unique backup identifier from UTC time and random bytes. */
function createBackupId(now: Date, randomId: () => string): string {
  const timestamp = now.toISOString().replace(/[-:.]/g, "");
  return `${timestamp}-${randomId()}`;
}

/** Returns the retention classes that receive a copy of the daily dump. */
function selectRetentionClasses(now: Date, config: BackupConfig): RetentionClass[] {
  const classes: RetentionClass[] = ["daily"];
  if (now.getUTCDay() === config.weeklyUtcDay) classes.push("weekly");
  if (now.getUTCDate() === config.monthlyUtcDay) classes.push("monthly");
  return classes;
}

/** Builds a stable B2 key whose category controls the lifecycle retention rule. */
function objectKey(config: BackupConfig, now: Date, retentionClass: RetentionClass, backupId: string): string {
  const datePath = now.toISOString().slice(0, 10).replace(/-/g, "/");
  return `${config.b2Prefix}/${retentionClass}/${datePath}/clashcookies-prod-${backupId}.dump.age`;
}

/** Validates an uploaded object without downloading database contents again. */
async function verifyUploadedObject(
  store: ObjectStore,
  key: string,
  bytes: number,
  sha256: string,
  retainUntil: Date,
  expectedMetadata: Record<string, string>
): Promise<void> {
  const head = await store.headObject(key);
  if (!head) throw new Error(`Uploaded backup object was not found: ${key}`);
  if (head.contentLength !== bytes) throw new Error(`Uploaded backup size mismatch: ${key}`);
  if (head.metadata.sha256?.toLowerCase() !== sha256) {
    throw new Error(`Uploaded backup checksum mismatch: ${key}`);
  }
  for (const [name, value] of Object.entries(expectedMetadata)) {
    if (head.metadata[name]?.toLowerCase() !== value.toLowerCase()) throw new Error(`Uploaded backup metadata mismatch: ${name}`);
  }
  const retention = await store.getObjectRetention(key);
  if (retention.mode !== "GOVERNANCE") throw new Error(`Backup object is not governance-locked: ${key}`);
  if (retention.retainUntil.getTime() < retainUntil.getTime()) {
    throw new Error(`Backup object retention is shorter than required: ${key}`);
  }
}

/** Retries an idempotent unique-object upload while refusing to overwrite a mismatched object. */
async function uploadWithRetry(
  store: ObjectStore,
  input: Omit<PutObjectInput, "retainUntil">,
  retentionDays: number,
  bytes: number,
  sha256: string,
  maxAttempts: number,
  sleep: (milliseconds: number) => Promise<void>,
  now: () => Date
): Promise<Date> {
  let requiredRetainUntil: Date | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const existing = await store.headObject(input.key);
    requiredRetainUntil ??= new Date(
      Math.ceil(
        (now().getTime() + retentionDays * 24 * 60 * 60 * 1000 + BACKUP_RETENTION_SAFETY_MS) / 1_000
      ) * 1_000
    );
    if (existing) {
      await verifyUploadedObject(store, input.key, bytes, sha256, requiredRetainUntil, input.metadata);
      return requiredRetainUntil;
    }
    try {
      await store.putObject({ ...input, retainUntil: requiredRetainUntil });
      await verifyUploadedObject(store, input.key, bytes, sha256, requiredRetainUntil, input.metadata);
      return requiredRetainUntil;
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      await sleep(250 * 2 ** (attempt - 1));
    }
  }
  throw new Error("Backup upload did not complete");
}

const EXECUTION_RETRY_DELAYS_MS = [5_000, 15_000] as const;

function assertBackupNotInterrupted(dependencies: BackupDependencies): void {
  if (dependencies.isInterrupted?.()) {
    throw new BackupExecutionError("backup_interrupted", { exitStatus: 143 });
  }
}

async function cleanupOwnedTemporaryDirectory(identity: BackupAttemptIdentity): Promise<void> {
  let current;
  try {
    current = await lstat(identity.attemptPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  }
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    !isSameOwnedIdentity(current, { dev: identity.directoryDev, ino: identity.directoryIno, uid: identity.ownerUid })
  ) {
    throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  }
  try {
    const marker = await lstat(identity.markerPath);
    if (
      !marker.isFile() ||
      marker.isSymbolicLink() ||
      !isSameOwnedIdentity(marker, { dev: identity.markerDev, ino: identity.markerIno, uid: identity.ownerUid }) ||
      (await readFile(identity.markerPath, "utf8")) !== identity.markerContents
    ) {
      throw new Error("attempt identity changed");
    }
    await rm(identity.attemptPath, { recursive: true, force: true });
  } catch {
    throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  }
}

async function executeBackupOnce(
  config: BackupConfig,
  dependencies: BackupDependencies,
  createdAt: Date,
  backupId: string,
  sleep: (milliseconds: number) => Promise<void>,
  now: () => Date,
  assertCanContinue: () => void
): Promise<BackupResult> {
  const temporaryDirectory = await mkdtemp(join(resolve(config.stagingDirectory), ATTEMPT_DIRECTORY_PREFIX));
  const temporaryDirectoryStats = await lstat(temporaryDirectory);
  const createdByUid = getCurrentUid();
  if (!temporaryDirectoryStats.isDirectory() || temporaryDirectoryStats.isSymbolicLink() || (createdByUid !== undefined && temporaryDirectoryStats.uid !== createdByUid)) {
    throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  }
  const markerPath = join(temporaryDirectory, ATTEMPT_MARKER_FILE);
  const markerContents = `clashcookies-backup-attempt-v1\npid=${process.pid}\nbackup_id=${backupId}\ntoken=${randomBytes(16).toString("hex")}\n`;
  await writeFile(markerPath, markerContents, { flag: "wx", mode: 0o600 });
  const markerStats = await lstat(markerPath);
  if (!markerStats.isFile() || markerStats.isSymbolicLink() || (createdByUid !== undefined && markerStats.uid !== createdByUid)) {
    throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  }
  const attemptIdentity: BackupAttemptIdentity = {
    attemptPath: temporaryDirectory,
    directoryDev: temporaryDirectoryStats.dev,
    directoryIno: temporaryDirectoryStats.ino,
    markerPath,
    markerDev: markerStats.dev,
    markerIno: markerStats.ino,
    markerContents,
    ownerUid: createdByUid,
  };
  const dumpPath = join(temporaryDirectory, `${backupId}.dump`);
  const encryptedPath = join(temporaryDirectory, `${backupId}.dump.age`);
  let stage: BackupStage = "database_dump";
  let result: BackupResult | undefined;
  let primaryError: unknown;

  try {
    assertBackupNotInterrupted(dependencies);
    const databaseIdentitySha256 = await dependencies.inspectDatabase();
    if (!/^[a-f0-9]{64}$/.test(databaseIdentitySha256)) throw new BackupExecutionError("database_identity_invalid", { exitStatus: 78 });
    await dependencies.runDump(dumpPath);
    if (await dependencies.inspectDatabase() !== databaseIdentitySha256) throw new BackupExecutionError("database_identity_changed", { exitStatus: 78 });
    const dumpStats = await stat(dumpPath);
    if (dumpStats.size <= 0) throw new Error("pg_dump produced an empty archive");
    stage = "age_encryption";
    assertBackupNotInterrupted(dependencies);
    await dependencies.encryptDump(dumpPath, encryptedPath, config.ageRecipients);
    const encryptedStats = await stat(encryptedPath);
    if (encryptedStats.size <= 0) throw new Error("age produced an empty archive");
    const sha256 = await sha256File(encryptedPath, assertCanContinue);
    const objects: BackupObject[] = [];

    for (const retentionClass of selectRetentionClasses(createdAt, config)) {
      stage = `${retentionClass}_object` as BackupStage;
      assertBackupNotInterrupted(dependencies);
      const key = objectKey(config, createdAt, retentionClass, backupId);
      const retainUntil = await uploadWithRetry(
        dependencies.objectStore,
        {
          bodyPath: encryptedPath,
          key,
          metadata: { backupid: backupId, retention: retentionClass, sha256, databaseidentity: databaseIdentitySha256 },
        },
        BACKUP_RETENTION_DAYS[retentionClass],
        encryptedStats.size,
        sha256,
        config.maxAttempts,
        sleep,
        now
      );
      objects.push({
        key,
        retentionClass,
        retainUntil: retainUntil.toISOString(),
        sha256,
        bytes: encryptedStats.size,
      });
    }
    assertBackupNotInterrupted(dependencies);
    result = { backupId, createdAt: createdAt.toISOString(), bytes: encryptedStats.size, sha256, databaseIdentitySha256, objects };
  } catch (error) {
    if (error instanceof Error) (error as BackupError).stage = stage;
    primaryError = error;
  }

  let cleanupError: unknown;
  try {
    await cleanupOwnedTemporaryDirectory(attemptIdentity);
  } catch (error) {
    cleanupError = error;
  }
  if (cleanupError) throw cleanupError;
  if (primaryError) throw primaryError;
  if (!result) throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
  assertCanContinue();
  if (config.successReceiptPath) {
    await (dependencies.writeSuccessReceipt ?? ((value) => writeBackupSuccessReceipt(config.successReceiptPath!, value, now())))(result);
  }
  return result;
}

/** Runs one encrypted dump upload with bounded admission/lock retries. */
export async function runBackup(
  config: BackupConfig,
  dependencies: BackupDependencies
): Promise<BackupResult> {
  const now = dependencies.now ?? (() => new Date());
  const randomId = dependencies.randomId ?? (() => randomBytes(6).toString("hex"));
  const sleep = dependencies.sleep ?? ((milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)));
  const logger = dependencies.logger ?? console;
  const createdAt = now();
  const backupId = createBackupId(createdAt, randomId);
  const attempts = Math.min(Math.max(config.executionAttempts, 1), BACKUP_RESOURCE_THRESHOLDS.maximumExecutionAttempts);
  const deadline = Date.now() + BACKUP_EXECUTION_DEADLINE_MS;
  const assertWithinDeadline = (): void => {
    if (Date.now() >= deadline) {
      throw new BackupExecutionError("backup_interrupted", { exitStatus: 124 });
    }
  };
  const boundedSleep = async (milliseconds: number): Promise<void> => {
    assertWithinDeadline();
    await sleep(Math.min(milliseconds, Math.max(0, deadline - Date.now())));
    assertWithinDeadline();
  };
  const assertCanContinue = (): void => {
    assertWithinDeadline();
    assertBackupNotInterrupted(dependencies);
  };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let lease: BackupLockLease | undefined;
    let result: BackupResult | undefined;
    let failure: unknown;
    try {
      assertWithinDeadline();
      await assertNoInterruptedBackupArtifacts(config.stagingDirectory);
      if (dependencies.admitResources) {
        try {
          await dependencies.admitResources();
        } catch (error) {
          if (error instanceof BackupExecutionError) throw error;
          throw deferredError("resource_admission", false);
        }
      }
      lease = await dependencies.executionGuard?.acquire();
      lease?.assertHeld();
      if (dependencies.admitResources) {
        try {
          await dependencies.admitResources();
        } catch (error) {
          if (error instanceof BackupExecutionError) throw error;
          throw deferredError("resource_admission", false);
        }
      }
      lease?.assertHeld();
      result = await executeBackupOnce(config, dependencies, createdAt, backupId, boundedSleep, now, assertCanContinue);
      lease?.assertHeld();
      assertBackupNotInterrupted(dependencies);
    } catch (error) {
      failure = error;
    } finally {
      if (lease) {
        try {
          await lease.release();
        } catch (error) {
          failure = error;
        }
      }
    }

    if (failure) {
      let normalized: unknown = failure;
      const retryable = normalized instanceof BackupExecutionError && normalized.retryable;
      if (retryable && attempt < attempts) {
        try {
          await boundedSleep(EXECUTION_RETRY_DELAYS_MS[attempt - 1] ?? EXECUTION_RETRY_DELAYS_MS.at(-1)!);
          continue;
        } catch (error) {
          normalized = error;
        }
      }
      if (dependencies.notify) {
        try {
          if (normalized instanceof BackupExecutionError && normalized.code === "backup_deferred") {
            await dependencies.notify({ backupId, event: "backup_deferred", reason: normalized.reason ?? "retry_exhausted" });
          } else {
            await dependencies.notify({ backupId, event: "backup_failed" });
          }
        } catch {
          logger.error(`[backup] failure alert delivery failed backupId=${backupId}`);
        }
      }
      throw normalized;
    }

    if (!result) {
      throw new BackupExecutionError("backup_cleanup_failed", { exitStatus: 1 });
    }
    try {
      assertWithinDeadline();
      assertBackupNotInterrupted(dependencies);
      if (dependencies.notify) {
        await dependencies.notify({ backupId, event: "backup_succeeded", objectCount: result.objects.length });
      }
      logger.log(`[backup] completed backupId=${backupId} objects=${result.objects.length} bytes=${result.bytes}`);
      return result;
    } catch (error) {
      if (dependencies.notify) {
        try {
          await dependencies.notify({ backupId, event: "backup_failed" });
        } catch {
          logger.error(`[backup] failure alert delivery failed backupId=${backupId}`);
        }
      }
      throw error;
    }
  }
  throw deferredError("retry_exhausted", false);
}

/** Sends a bounded status notification without including database, credential, or command details. */
export async function sendBackupNotification(
  notification: BackupNotification,
  heartbeatUrl?: string,
  failureAlertUrl?: string,
  signal?: AbortSignal
): Promise<void> {
  const url = notification.event === "backup_succeeded" ? heartbeatUrl : failureAlertUrl;
  if (!url) return;
  await new Promise<void>((resolvePromise, reject) => {
    const target = new URL(url);
    if (target.protocol !== "https:") {
      reject(new Error("Backup notification URL must use HTTPS"));
      return;
    }
    const requestBody = JSON.stringify({
      backup_id: notification.backupId,
      event: notification.event,
      object_count: notification.objectCount,
      reason: notification.reason,
    });
    const notificationRequest = request(
      target,
      {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(requestBody),
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          const statusCode = response.statusCode ?? 0;
          if (statusCode >= 200 && statusCode < 300) {
            resolvePromise();
          } else {
            reject(new Error(`Backup notification returned HTTP ${statusCode}`));
          }
        });
      }
    );
    notificationRequest.setTimeout(5_000, () => notificationRequest.destroy(new Error("Backup notification timed out")));
    notificationRequest.on("error", reject);
    notificationRequest.end(requestBody);
  });
}
