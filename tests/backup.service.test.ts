import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BACKUP_RETENTION_DAYS,
  BACKUP_RESOURCE_THRESHOLDS,
  BackupConfig,
  BackupDependencies,
  BackupExecutionError,
  HeadObject,
  ObjectRetention,
  ObjectStore,
  assertBackupResourceAdmission,
  createCommandRunner,
  createDatabaseIdentityProbe,
  createDeploymentLockGuard,
  createB2ObjectStore,
  createPgDumpRunner,
  formatBackupError,
  loadBackupConfig,
  runBackup,
  sha256File,
  verifyBackupRunnerIntegrity,
} from "../src/backup/BackupService";

const temporaryDirectories: string[] = [];

const baseConfig: Omit<BackupConfig, "stagingDirectory"> = {
  databaseService: "clashcookies_backup",
  pgDumpPath: "/usr/lib/postgresql/17/bin/pg_dump",
  psqlPath: "/usr/lib/postgresql/17/bin/psql",
  pgServiceFile: "/etc/clashcookies/pg_service.conf",
  pgPassFile: "/etc/clashcookies/.pgpass",
  b2Bucket: "clashcookies-prod-backups",
  b2Endpoint: "https://s3.example.invalid",
  b2Region: "us-west-004",
  b2Prefix: "clashcookies-prod",
  ageRecipients: ["age1primary", "age1emergency"],
  weeklyUtcDay: 0,
  monthlyUtcDay: 1,
  maxAttempts: 3,
  executionAttempts: 3,
  deploymentLockFile: "/tmp/clashcookies-deploy.lock.flock",
  deploymentLockOwnerUid: 1000,
  runnerSha256: "a".repeat(64),
  serviceSha256: "b".repeat(64),
};

async function makeDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clashcookies-backup-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function makeStore(options: {
  head?: (key: string) => Promise<HeadObject | null>;
  put?: ObjectStore["putObject"];
  retention?: (key: string) => Promise<ObjectRetention>;
} = {}): ObjectStore {
  const stored = new Map<string, HeadObject>();
  const retained = new Map<string, ObjectRetention>();
  return {
    headObject: options.head ?? (async (key) => stored.get(key) ?? null),
    putObject: async (input) => {
      if (options.put) await options.put(input);
      const fileStats = await stat(input.bodyPath);
      stored.set(input.key, {
        contentLength: fileStats.size,
        metadata: input.metadata,
      });
      retained.set(input.key, { mode: "GOVERNANCE", retainUntil: input.retainUntil });
    },
    getObjectRetention:
      options.retention ??
      (async (key) => retained.get(key) ?? { mode: "GOVERNANCE", retainUntil: new Date("2030-01-01T00:00:00.000Z") }),
  };
}

function makeDependencies(objectStore: ObjectStore): BackupDependencies {
  return {
    inspectDatabase: async () => "c".repeat(64),
    runDump: async (outputPath) => writeFile(outputPath, "dump"),
    encryptDump: async (inputPath, outputPath, recipients) => {
      expect(await readFile(inputPath, "utf8")).toBe("dump");
      expect(recipients).toEqual(baseConfig.ageRecipients);
      await writeFile(outputPath, "encrypted-dump");
    },
    objectStore,
    now: () => new Date("2026-11-15T02:15:00.000Z"),
    randomId: () => "abc123",
    sleep: async () => undefined,
    logger: { log: vi.fn(), error: vi.fn() },
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("loadBackupConfig", () => {
  const configEnv = {
    BACKUP_DATABASE_SERVICE: "backup",
    BACKUP_PG_DUMP_PATH: "/usr/lib/postgresql/17/bin/pg_dump",
    BACKUP_PSQL_PATH: "/usr/lib/postgresql/17/bin/psql",
    BACKUP_PG_SERVICEFILE: "/etc/pg_service.conf",
    BACKUP_PGPASSFILE: "/etc/.pgpass",
    BACKUP_STAGING_DIR: "/var/lib/backup",
    BACKUP_B2_BUCKET: "bucket",
    BACKUP_B2_ENDPOINT: "https://s3.example.invalid",
    AWS_DEFAULT_REGION: "us-west-004",
    BACKUP_B2_PREFIX: "prod",
    BACKUP_AGE_RECIPIENT_PRIMARY: "age1primary",
    BACKUP_AGE_RECIPIENT_EMERGENCY: "age1emergency",
    BACKUP_DEPLOYMENT_LOCK_FILE: "/home/tilo/apps/clashcookies-prod-deploy.lock.flock",
    BACKUP_DEPLOYMENT_LOCK_OWNER_UID: "1000",
    BACKUP_RUNNER_SHA256: "a".repeat(64),
    BACKUP_SERVICE_SHA256: "b".repeat(64),
  };

  it("requires public recipients and a service-file database identity", () => {
    expect(() => loadBackupConfig({})).toThrow("BACKUP_AGE_RECIPIENT_PRIMARY");
    expect(loadBackupConfig(configEnv).databaseService).toBe("backup");
    expect(loadBackupConfig(configEnv).pgDumpPath).toBe(configEnv.BACKUP_PG_DUMP_PATH);
    expect(loadBackupConfig(configEnv).b2Region).toBe("us-west-004");
    expect(loadBackupConfig(configEnv).successReceiptPath).toBe("/var/lib/clashcookies-backup-receipts/deploy-success.json");
    const { AWS_DEFAULT_REGION: _omit, ...missingRegion } = configEnv;
    expect(() => loadBackupConfig(missingRegion)).toThrow("AWS_DEFAULT_REGION");
  });

  it("accepts calendar month days 1 through 31 and rejects invalid values", () => {
    expect(loadBackupConfig({ ...configEnv, BACKUP_MONTHLY_UTC_DAY: "31" }).monthlyUtcDay).toBe(31);
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_MONTHLY_UTC_DAY: "0" })).toThrow(
      "BACKUP_MONTHLY_UTC_DAY must be an integer from 1 through 31"
    );
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_MONTHLY_UTC_DAY: "32" })).toThrow(
      "BACKUP_MONTHLY_UTC_DAY must be an integer from 1 through 31"
    );
  });

  it("requires the exact deployment lock identity and compiled runner digest", () => {
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_DEPLOYMENT_LOCK_FILE: "" })).toThrow(
      "BACKUP_DEPLOYMENT_LOCK_FILE"
    );
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_RUNNER_SHA256: "not-a-digest" })).toThrow(
      "BACKUP_RUNNER_SHA256"
    );
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_SERVICE_SHA256: "not-a-digest" })).toThrow(
      "BACKUP_SERVICE_SHA256"
    );
    expect(() => loadBackupConfig({ ...configEnv, BACKUP_DEPLOYMENT_LOCK_OWNER_UID: "" })).toThrow(
      "BACKUP_DEPLOYMENT_LOCK_OWNER_UID"
    );
    expect(loadBackupConfig(configEnv).executionAttempts).toBe(3);
  });

  it("pins the isolated Node executable, local-only PostgreSQL service and B2 region examples", async () => {
    const [systemdService, pgServiceExample, backupEnvExample] = await Promise.all([
      readFile("ops/backup/systemd/clashcookies-backup.service", "utf8"),
      readFile("ops/backup/pg_service.conf.example", "utf8"),
      readFile("ops/backup/backup.env.example", "utf8"),
    ]);
    expect(systemdService).toContain(
      "ExecStart=/opt/clashcookies-node24/bin/node /opt/clashcookies/dist/scripts/backup.js"
    );
    expect(systemdService).not.toContain("ExecStart=/usr/bin/node");
    expect(pgServiceExample).toContain("host=127.0.0.1");
    expect(pgServiceExample).toContain("sslmode=disable");
    expect(pgServiceExample).not.toContain("sslmode=require");
    expect(backupEnvExample).toContain("BACKUP_B2_ENDPOINT=https://s3.us-west-004.backblazeb2.com");
    expect(backupEnvExample).toContain("AWS_DEFAULT_REGION=us-west-004");
    expect(backupEnvExample).not.toContain("AWS_DEFAULT_REGION=us-east-1");
    expect(backupEnvExample).toContain("BACKUP_DEPLOYMENT_LOCK_FILE=/home/tilo/apps/clashcookies-prod-deploy.lock.flock");
    expect(backupEnvExample).toContain("BACKUP_RUNNER_SHA256=");
    expect(backupEnvExample).toContain("BACKUP_SERVICE_SHA256=");
    expect(backupEnvExample).toContain("BACKUP_DEPLOYMENT_LOCK_OWNER_UID=");
  });

  it("documents readable service files and strict service-account password permissions", async () => {
    const readme = await readFile("ops/backup/README.md", "utf8");
    expect(readme).toContain("install -o root -g root -m 0644 pg_service.conf");
    expect(readme).toContain("install -o clashcookies-backup -g clashcookies-backup -m 0600 .pgpass");
  });

  it("limits automatic migration backup elevation to one exact fixed unit start", async () => {
    const rules = await readFile("ops/backup/clashcookies-backup-deploy.sudoers", "utf8");
    const activeRules = rules.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
    expect(activeRules).toEqual(["tilo ALL=(root) NOPASSWD: /usr/bin/systemctl start clashcookies-backup.service"]);
    expect(rules).not.toContain("* ");
    expect(rules).not.toContain("sh -c");
  });

  it("defines bounded systemd lock, deadline, restart, and resource contracts", async () => {
    const systemdService = await readFile("ops/backup/systemd/clashcookies-backup.service", "utf8");
    expect(systemdService).toContain(
      "OpenFile=/home/tilo/apps/clashcookies-prod-deploy.lock.flock:fb027-deploy-lock:read-only"
    );
    expect(systemdService).toContain("TimeoutStartSec=15min");
    expect(systemdService).toContain("MemoryMax=256M");
    expect(systemdService).toContain("MemorySwapMax=64M");
    expect(systemdService).not.toContain("Restart=on-failure");
    expect(systemdService).toContain("ProtectHome=true");
    expect(systemdService).toContain("ReadWritePaths=/var/lib/clashcookies-backup /var/lib/clashcookies-backup-receipts");
    expect(systemdService).toContain("OpenFile=/home/tilo/apps/clashcookies-prod-deploy.lock.flock:fb027-deploy-lock:read-only");
  });

  it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/systemd-analyze"))("syntax-checks the OpenFile and ProtectHome contract with systemd-analyze", async () => {
    const directory = await makeDirectory();
    const lockPath = join(directory, "deployment.lock.flock");
    const unitPath = join(directory, "clashcookies-backup.service");
    await writeFile(lockPath, "", { mode: 0o600 });
    const source = await readFile("ops/backup/systemd/clashcookies-backup.service", "utf8");
    const fixture = source
      .replace("User=clashcookies-backup", "User=root")
      .replace("Group=clashcookies-backup", "Group=root")
      .replace("EnvironmentFile=/etc/clashcookies/backup.env\n", "")
      .replace("WorkingDirectory=/opt/clashcookies", "WorkingDirectory=/tmp")
      .replace("ExecStart=/opt/clashcookies-node24/bin/node /opt/clashcookies/dist/scripts/backup.js", "ExecStart=/bin/true")
      .replace("OpenFile=/home/tilo/apps/clashcookies-prod-deploy.lock.flock", `OpenFile=${lockPath}`)
      .replace("ReadWritePaths=/var/lib/clashcookies-backup /var/lib/clashcookies-backup-receipts", "ReadWritePaths=/tmp");
    await writeFile(unitPath, fixture);
    const result = spawnSync("/usr/bin/systemd-analyze", ["verify", unitPath], { encoding: "utf8" });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    // This fixture is deliberately root/tmp/true: runtime OpenFile handoff is a separate installation gate.
  });
});

describe("database-bound backup identity", () => {
  it("atomically replaces the success receipt only after protected uploads and records the systemd invocation", async () => {
    const directory = await makeDirectory();
    const receiptPath = join(directory, "deploy-success.json");
    await writeFile(receiptPath, "stale receipt\n", { mode: 0o640 });
    const dependencies = makeDependencies(makeStore());
    const originalInvocation = process.env.INVOCATION_ID;
    process.env.INVOCATION_ID = "f".repeat(32);
    try {
      const result = await runBackup({ ...baseConfig, stagingDirectory: directory, successReceiptPath: receiptPath }, dependencies);
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
      expect(receipt.contract).toBe("clashcookies.backup-success-receipt");
      expect(receipt.version).toBe(1);
      expect(receipt.receiptId).toMatch(/^[a-f0-9]{32}$/);
      expect(receipt.invocationId).toBe("f".repeat(32));
      expect(receipt.backupId).toBe(result.backupId);
      expect(receipt.sha256).toBe(result.sha256);
      expect(receipt.databaseIdentitySha256).toBe(result.databaseIdentitySha256);
      expect(receipt.objects).toEqual(result.objects.map(({ key, retentionClass, bytes, sha256 }) => ({ key, retentionClass, bytes, sha256 })));
      expect((await stat(receiptPath)).mode & 0o777).toBe(0o640);
      expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      if (originalInvocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = originalInvocation;
    }
  });

  it("does not write a success receipt when protected upload verification fails", async () => {
    const directory = await makeDirectory();
    const receiptPath = join(directory, "deploy-success.json");
    await writeFile(receiptPath, "previous receipt\n", { mode: 0o640 });
    const store = makeStore({ put: async () => { throw new Error("synthetic upload failure"); } });
    await expect(runBackup({ ...baseConfig, stagingDirectory: directory, successReceiptPath: receiptPath }, makeDependencies(store))).rejects.toThrow("synthetic upload failure");
    expect(await readFile(receiptPath, "utf8")).toBe("previous receipt\n");
    expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reads a bounded identity over the exact backup service and hashes only public target facts", async () => {
    const config = { ...baseConfig, stagingDirectory: "/tmp/backup" };
    const command = vi.fn(async (_name: string, _args: string[], _options?: { env?: NodeJS.ProcessEnv }) => ({ stdout: JSON.stringify({ database: "clashcookies", schema: "public", server_address: "172.18.0.2", server_port: 5432, server_version: "170009" }), stderr: "" }));
    const identity = await createDatabaseIdentityProbe(config, command)();
    expect(identity).toBe("61b8bd6bdc8557453d86612f8d3aa5a80c507c5575c7571de702729686841dda");
    expect(command).toHaveBeenCalledOnce();
    const [binary, args, options] = command.mock.calls[0];
    expect(binary).toBe(config.psqlPath);
    expect(args).toContain("service=" + config.databaseService);
    expect(args).toContain("-w");
    expect(args[args.indexOf("-c") + 1]).toContain("current_setting('server_version_num')");
    expect(options?.env?.PGSERVICEFILE).toBe(config.pgServiceFile);
    expect(options?.env?.PGPASSFILE).toBe(config.pgPassFile);
    expect(JSON.stringify(options?.env)).not.toContain("DATABASE_URL");
  });

  it("uses the receiver's ASCII JSON encoding without changing database or schema values", async () => {
    const command = async () => ({
      stdout: JSON.stringify({ database: "clashcookies_é", schema: "公😀", server_address: "172.18.0.2", server_port: 5432, server_version: "170009" }),
      stderr: "",
    });
    expect(await createDatabaseIdentityProbe(baseConfig, command)()).toBe("b7dbad3c5ee641778b5129e5f91d4bfd342724f9d14f5ddb83c3f3c24d9c306f");
  });

  it("refuses malformed database identity evidence", async () => {
    const command = async () => ({ stdout: "not-json", stderr: "" });
    await expect(createDatabaseIdentityProbe({ ...baseConfig, stagingDirectory: "/tmp/backup" }, command)()).rejects.toMatchObject({ code: "database_identity_invalid" });
  });

  it("checks identity again after dump and refuses upload when the target changes", async () => {
    const directory = await makeDirectory();
    const store = makeStore();
    const dependencies = makeDependencies(store);
    let observations = 0;
    dependencies.inspectDatabase = async () => (++observations === 1 ? "c".repeat(64) : "d".repeat(64));
    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({ code: "database_identity_changed" });
    expect(observations).toBe(2);
  });

  it("backs up a disposable PostgreSQL 17 identity into the fake off-host object store", async () => {
    const image = spawnSync("docker", ["image", "inspect", "postgres:17.12"], { encoding: "utf8" });
    if (image.status !== 0) return;
    const directory = await makeDirectory();
    const name = `cc-backup-db-${process.pid}-${Date.now()}`;
    const started = spawnSync("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=fixture-password", "postgres:17.12"], { encoding: "utf8" });
    expect(started.status, started.stderr).toBe(0);
    try {
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const probe = spawnSync("docker", ["exec", name, "pg_isready", "-U", "postgres"], { encoding: "utf8" });
        if (probe.status === 0) { ready = true; break; }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      }
      expect(ready).toBe(true);
      const serviceFile = join(directory, "pg_service.conf");
      const passFile = join(directory, ".pgpass");
      await writeFile(serviceFile, "[fixture]\nhost=127.0.0.1\nport=5432\ndbname=postgres\nuser=postgres\n", { mode: 0o600 });
      await writeFile(passFile, "127.0.0.1:5432:postgres:postgres:fixture-password\n", { mode: 0o600 });
      await chmod(passFile, 0o600);
      expect(spawnSync("docker", ["cp", serviceFile, `${name}:/tmp/pg_service.conf`]).status).toBe(0);
      expect(spawnSync("docker", ["cp", passFile, `${name}:/tmp/.pgpass`]).status).toBe(0);
      const config = { ...baseConfig, databaseService: "fixture", pgDumpPath: "/usr/lib/postgresql/17/bin/pg_dump", pgServiceFile: "/tmp/pg_service.conf", pgPassFile: "/tmp/.pgpass", psqlPath: "/usr/bin/psql", stagingDirectory: directory };
      const commandRunner = async (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
        const remoteEnv = Object.entries(options?.env ?? {}).filter(([key]) => ["PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGOPTIONS"].includes(key)).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
        const effectiveArgs = [...args];
        let outputPath: string | undefined;
        const outputIndex = effectiveArgs.indexOf("--file");
        if (outputIndex >= 0 && effectiveArgs[outputIndex + 1]) {
          outputPath = effectiveArgs[outputIndex + 1];
          effectiveArgs[outputIndex + 1] = "/tmp/clashcookies-fixture.dump";
        }
        const result = spawnSync("docker", ["exec", ...remoteEnv, name, command, ...effectiveArgs], { encoding: "utf8", timeout: 30_000 });
        if (result.status !== 0) throw new Error(`disposable PostgreSQL command failed: ${result.status}`);
        if (outputPath) {
          const copied = spawnSync("docker", ["cp", `${name}:/tmp/clashcookies-fixture.dump`, outputPath], { encoding: "utf8", timeout: 30_000 });
          if (copied.status !== 0) throw new Error(`disposable PostgreSQL dump copy failed: ${copied.status}`);
        }
        return { stdout: result.stdout, stderr: result.stderr };
      };
      const store = makeStore();
      const dependencies = makeDependencies(store);
      dependencies.inspectDatabase = createDatabaseIdentityProbe(config, commandRunner);
      dependencies.runDump = createPgDumpRunner(config, commandRunner);
      dependencies.encryptDump = async (inputPath, outputPath, recipients) => {
        expect((await stat(inputPath)).size).toBeGreaterThan(0);
        expect(recipients).toEqual(baseConfig.ageRecipients);
        await writeFile(outputPath, "synthetic-age-ciphertext");
      };
      const result = await runBackup(config, dependencies);
      expect(result.databaseIdentitySha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.objects.length).toBeGreaterThanOrEqual(1);
      const object = await store.headObject(result.objects[0]!.key);
      expect(object?.metadata.databaseidentity).toBe(result.databaseIdentitySha256);
    } finally {
      spawnSync("docker", ["rm", "-f", name], { encoding: "utf8" });
    }
  }, 60_000);
});

describe("M7b resource and lock admission", () => {
  it("rejects low available memory, swap, pressure, disk, or inode headroom", () => {
    const good = {
      availableMemoryBytes: BACKUP_RESOURCE_THRESHOLDS.minimumAvailableBytes,
      freeSwapBytes: BACKUP_RESOURCE_THRESHOLDS.minimumSwapFreeBytes,
      memoryPsiSomeAvg10: BACKUP_RESOURCE_THRESHOLDS.maximumMemoryPsiSomeAvg10,
      memoryPsiFullAvg10: BACKUP_RESOURCE_THRESHOLDS.maximumMemoryPsiFullAvg10,
      diskFreeBytes: BACKUP_RESOURCE_THRESHOLDS.minimumDiskFreeBytes,
      inodeFree: BACKUP_RESOURCE_THRESHOLDS.minimumInodeFree,
    };
    expect(() => assertBackupResourceAdmission(good)).not.toThrow();
    expect(BACKUP_RESOURCE_THRESHOLDS.minimumAvailableBytes).toBe(
      BACKUP_RESOURCE_THRESHOLDS.historicalPeakBytes + BACKUP_RESOURCE_THRESHOLDS.productionReserveBytes
    );
    expect(BACKUP_RESOURCE_THRESHOLDS.memoryMaxBytes).toBeGreaterThan(BACKUP_RESOURCE_THRESHOLDS.historicalPeakBytes);
    expect(BACKUP_RESOURCE_THRESHOLDS.memoryMaxBytes).toBeLessThan(BACKUP_RESOURCE_THRESHOLDS.minimumAvailableBytes);
    expect(() => assertBackupResourceAdmission({ ...good, memoryPsiSomeAvg10: 0.25, memoryPsiFullAvg10: 0.05 })).not.toThrow();
    expect(() =>
      assertBackupResourceAdmission({
        ...good,
        memoryPsiSomeAvg10: BACKUP_RESOURCE_THRESHOLDS.maximumMemoryPsiSomeAvg10 + 0.01,
      })
    ).toThrow(BackupExecutionError);
    expect(() => assertBackupResourceAdmission({ ...good, memoryPsiSomeAvg10: Number.NaN })).toThrow(BackupExecutionError);
    expect(() => assertBackupResourceAdmission({ ...good, availableMemoryBytes: good.availableMemoryBytes - 1 })).toThrow(
      BackupExecutionError
    );
    expect(() => assertBackupResourceAdmission({ ...good, freeSwapBytes: good.freeSwapBytes - 1 })).toThrow(
      BackupExecutionError
    );
    expect(() => assertBackupResourceAdmission({ ...good, memoryPsiFullAvg10: good.memoryPsiFullAvg10 + 0.1 })).toThrow(
      BackupExecutionError
    );
    expect(() => assertBackupResourceAdmission({ ...good, diskFreeBytes: good.diskFreeBytes - 1 })).toThrow(
      BackupExecutionError
    );
    expect(() => assertBackupResourceAdmission({ ...good, inodeFree: good.inodeFree - 1 })).toThrow(
      BackupExecutionError
    );
  });

  it.skipIf(process.platform !== "linux")("uses real Linux flock contention and descriptor lifetime", async () => {
    const { closeSync, openSync, writeFileSync } = await import("node:fs");
    const { spawn } = await import("node:child_process");
    const directory = await makeDirectory();
    const lockPath = join(directory, "deployment.lock.flock");
    writeFileSync(lockPath, "", { mode: 0o600 });
    const lockStats = await stat(lockPath);
    const holder = spawn("/usr/bin/flock", ["-n", lockPath, process.execPath, "-e", "process.stdout.write('ready'); setTimeout(() => undefined, 2000)"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolvePromise, reject) => {
      holder.stdout?.once("data", () => resolvePromise());
      holder.once("error", reject);
    });
    const descriptor = openSync(lockPath, "r");
    const env = { LISTEN_FDS: "1", LISTEN_FDNAMES: "fb027-deploy-lock" };
    const guard = createDeploymentLockGuard(
      { ...baseConfig, deploymentLockFile: lockPath, deploymentLockOwnerUid: lockStats.uid },
      { descriptorFd: descriptor, environment: env }
    );
    await expect(guard.acquire()).rejects.toMatchObject({ reason: "deployment_busy" });
    holder.kill("SIGTERM");
    await new Promise((resolvePromise) => holder.once("close", resolvePromise));
    const lease = await guard.acquire();
    lease.assertHeld();
    const deploymentHolder = spawn("/usr/bin/flock", ["-n", lockPath, "sleep", "2"], { stdio: "ignore" });
    await new Promise((resolvePromise) => deploymentHolder.once("close", resolvePromise));
    expect(deploymentHolder.exitCode).toBe(1);
    await lease.release();
    const postReleaseHolder = spawn("/usr/bin/flock", ["-n", lockPath, "sleep", "0.1"], { stdio: "ignore" });
    await new Promise((resolvePromise) => postReleaseHolder.once("close", resolvePromise));
    expect(postReleaseHolder.exitCode).toBe(0);
    closeSync(descriptor);
  });

  it("rejects missing or misnamed systemd lock descriptors without opening a path", async () => {
    await expect(
      createDeploymentLockGuard(baseConfig, {
        descriptorFd: 99_999,
        environment: { LISTEN_FDS: "0", LISTEN_FDNAMES: "" },
      }).acquire()
    ).rejects.toMatchObject({ code: "backup_deferred", reason: "lock_descriptor_invalid" });
  });

  it("accepts only the digest of an installed regular runner file", async () => {
    const directory = await makeDirectory();
    const runnerPath = join(directory, "backup.js");
    const contents = "compiled runner";
    await writeFile(runnerPath, contents, { mode: 0o755 });
    const digest = createHash("sha256").update(contents).digest("hex");
    await expect(verifyBackupRunnerIntegrity(runnerPath, digest)).resolves.toBeUndefined();
    await expect(verifyBackupRunnerIntegrity(runnerPath, "0".repeat(64))).rejects.toMatchObject({
      code: "backup_runner_integrity",
    });
  });
});

describe("command adapters", () => {
  it.skipIf(process.platform !== "linux")("waits for an interrupted subprocess to exit before rejecting", async () => {
    const controller = new AbortController();
    const runner = createCommandRunner(controller.signal);
    const command = runner(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => setTimeout(() => process.exit(143), 100)); setTimeout(() => undefined, 30000)",
    ]);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    controller.abort();
    await expect(command).rejects.toMatchObject({ code: "backup_command_failed" });
  });

  it.skipIf(process.platform !== "linux")("escalates a subprocess that ignores termination", async () => {
    const controller = new AbortController();
    const runner = createCommandRunner(controller.signal);
    const command = runner(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); setTimeout(() => undefined, 30000)"]);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    controller.abort();
    await expect(command).rejects.toMatchObject({ code: "backup_command_failed" });
  }, 12_000);

  it("uses a PostgreSQL service identity and read-only guard without a URL", async () => {
    const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const commandRunner = async (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ command, args, env: options?.env });
      return args[0] === "--version"
        ? { stdout: "pg_dump (PostgreSQL) 17.9", stderr: "" }
        : { stdout: "", stderr: "" };
    };
    await createPgDumpRunner(baseConfig, commandRunner)("/tmp/backup.dump");
    expect(calls[0]).toEqual({
      command: baseConfig.pgDumpPath,
      args: ["--version"],
      env: expect.objectContaining({
        PGSERVICE: "clashcookies_backup",
        PGSERVICEFILE: "/etc/clashcookies/pg_service.conf",
        PGPASSFILE: "/etc/clashcookies/.pgpass",
        PGOPTIONS: "-c default_transaction_read_only=on",
      }),
    });
    expect(calls[1]).toEqual({
      command: baseConfig.pgDumpPath,
      args: ["--format=custom", "--no-password", "--file", "/tmp/backup.dump", "--dbname", "service=clashcookies_backup"],
      env: expect.objectContaining({
        PGSERVICE: "clashcookies_backup",
        PGSERVICEFILE: "/etc/clashcookies/pg_service.conf",
        PGPASSFILE: "/etc/clashcookies/.pgpass",
        PGOPTIONS: "-c default_transaction_read_only=on",
      }),
    });
  });

  it("fails closed when the configured pg_dump is not PostgreSQL 17", async () => {
    const commandRunner = vi.fn(async () => ({ stdout: "pg_dump (PostgreSQL) 16.15", stderr: "" }));
    await expect(createPgDumpRunner(baseConfig, commandRunner)("/tmp/backup.dump")).rejects.toThrow(
      "Configured pg_dump must be PostgreSQL 17"
    );
    expect(commandRunner).toHaveBeenCalledTimes(1);
  });

  it("sends Governance Object Lock arguments and treats only 404 as missing", async () => {
    const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const commandRunner = async (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ command, args, env: options?.env });
      return { stdout: "{}", stderr: "" };
    };
    const store = createB2ObjectStore(baseConfig, commandRunner);
    await store.putObject({
      bodyPath: "/tmp/backup.dump.age",
      key: "clashcookies-prod/daily/example.dump.age",
      metadata: { sha256: "abc" },
      retainUntil: new Date("2026-11-29T02:15:00.000Z"),
    });
    expect(calls[0]?.args).toContain("--object-lock-mode");
    expect(calls[0]?.args).toContain("GOVERNANCE");
    expect(calls[0]?.env?.AWS_DEFAULT_REGION).toBe("us-west-004");
    expect(calls[0]?.args).toContain("--object-lock-retain-until-date");

    const missingRunner = async () => {
      const error = new Error("not found") as Error & { stderr: string };
      error.stderr = "An error occurred (404) when calling the HeadObject operation";
      throw error;
    };
    await expect(createB2ObjectStore(baseConfig, missingRunner).headObject("missing")).resolves.toBeNull();
  });
});

describe("sha256File", () => {
  it("matches the digest of the same binary contents read at once", async () => {
    const directory = await makeDirectory();
    const filePath = join(directory, "archive.dump.age");
    const contents = Buffer.alloc(256 * 1024 + 17);
    for (let index = 0; index < contents.length; index += 1) contents[index] = index % 251;
    await writeFile(filePath, contents);

    const expected = createHash("sha256").update(contents).digest("hex");
    await expect(sha256File(filePath)).resolves.toBe(expected);
  });

  it("propagates a checksum read failure", async () => {
    const directory = await makeDirectory();
    await expect(sha256File(join(directory, "missing.dump.age"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stops checksum work when the continuation guard reports interruption", async () => {
    const directory = await makeDirectory();
    const filePath = join(directory, "archive.dump.age");
    await writeFile(filePath, Buffer.alloc(256 * 1024, 0x5a));
    let guardCalls = 0;

    await expect(
      sha256File(filePath, () => {
        guardCalls += 1;
        if (guardCalls > 1) throw new BackupExecutionError("backup_interrupted", { exitStatus: 143 });
      })
    ).rejects.toMatchObject({ code: "backup_interrupted" });
    expect(guardCalls).toBeGreaterThan(1);
  });
});

describe("runBackup", () => {
  it("uploads daily and weekly copies with governance retention", async () => {
    const directory = await makeDirectory();
    const uploads: Array<{ key: string; retainUntil: Date; metadata: Record<string, string> }> = [];
    const store = makeStore({
      put: async (input) => uploads.push({ key: input.key, retainUntil: input.retainUntil, metadata: input.metadata }),
    });
    const result = await runBackup({ ...baseConfig, stagingDirectory: directory }, makeDependencies(store));

    expect(result.objects).toHaveLength(2);
    expect(uploads.map((upload) => upload.key)).toEqual([
      expect.stringContaining("/daily/2026/11/15/"),
      expect.stringContaining("/weekly/2026/11/15/"),
    ]);
    expect(uploads[0]?.metadata.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(uploads[0]?.metadata.databaseidentity).toBe("c".repeat(64));
    expect(uploads[0]?.retainUntil.toISOString()).toBe("2026-11-29T03:15:00.000Z");
    expect(BACKUP_RETENTION_DAYS.daily).toBe(14);
    expect(BACKUP_RETENTION_DAYS.weekly).toBe(56);
  });

  it("adds a monthly copy on the configured UTC day", async () => {
    const directory = await makeDirectory();
    const keys: string[] = [];
    const store = makeStore({ put: async ({ key }) => keys.push(key) });
    await runBackup(
      { ...baseConfig, stagingDirectory: directory, monthlyUtcDay: 15 },
      makeDependencies(store)
    );
    expect(keys).toHaveLength(3);
    expect(keys.some((key) => key.includes("/monthly/"))).toBe(true);
  });

  it("anchors retention to upload time instead of capture start time", async () => {
    const directory = await makeDirectory();
    const uploads: Array<{ retainUntil: Date }> = [];
    const store = makeStore({ put: async (input) => uploads.push({ retainUntil: input.retainUntil }) });
    const dependencies = makeDependencies(store);
    const times = [
      new Date("2026-11-15T02:15:00.000Z"),
      new Date("2026-11-15T05:00:00.000Z"),
      new Date("2026-11-15T05:01:00.000Z"),
    ];
    dependencies.now = () => times.shift() ?? new Date("2026-11-15T05:01:00.000Z");

    await runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies);

    expect(uploads[0]?.retainUntil.toISOString()).toBe("2026-11-29T06:00:00.000Z");
  });

  it("rounds retention deadlines up to whole-second precision without shortening the period", async () => {
    const directory = await makeDirectory();
    const uploads: Array<{ retainUntil: Date }> = [];
    const store = makeStore({ put: async (input) => uploads.push({ retainUntil: input.retainUntil }) });
    const dependencies = makeDependencies(store);
    dependencies.now = () => new Date("2026-11-15T02:15:00.001Z");

    await runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies);

    expect(uploads[0]?.retainUntil.toISOString()).toBe("2026-11-29T03:15:01.000Z");
  });

  it("keeps one required deadline when a successful upload is retried after verification fails", async () => {
    const directory = await makeDirectory();
    let retentionChecks = 0;
    const uploads: Array<{ retainUntil: Date }> = [];
    const store = makeStore({
      put: async (input) => uploads.push({ retainUntil: input.retainUntil }),
      retention: async () => {
        retentionChecks += 1;
        if (retentionChecks === 1) throw new Error("simulated transient retention read failure");
        return { mode: "GOVERNANCE", retainUntil: uploads[0]!.retainUntil };
      },
    });
    const dependencies = makeDependencies(store);
    const times = [
      new Date("2026-11-15T02:15:00.000Z"),
      new Date("2026-11-15T05:00:00.001Z"),
      new Date("2026-11-15T06:00:00.001Z"),
    ];
    dependencies.now = () => times.shift() ?? new Date("2026-11-15T06:00:00.001Z");

    const result = await runBackup({ ...baseConfig, stagingDirectory: directory, weeklyUtcDay: 1 }, dependencies);

    expect(result.objects[0]?.retainUntil).toBe("2026-11-29T06:00:01.000Z");
    expect(uploads).toHaveLength(1);
  });

  it("does not leave temporary dump or encrypted files after failure", async () => {
    const directory = await makeDirectory();
    const dependencies = makeDependencies(makeStore());
    dependencies.encryptDump = async () => {
      throw new Error("simulated age interruption");
    };

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toThrow(
      "simulated age interruption"
    );
    expect((await stat(directory)).isDirectory()).toBe(true);
    expect(await readdir(directory)).toEqual([]);
  });

  it("cleans its owned directory when checksum reading fails", async () => {
    const directory = await makeDirectory();
    const dependencies = makeDependencies(makeStore());
    dependencies.encryptDump = async (_inputPath, outputPath) => {
      await writeFile(outputPath, "encrypted-dump");
      await rm(outputPath);
    };

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readdir(directory)).toEqual([]);
  });

  it("interrupts during a multichunk checksum before upload, notification, and cleanup", async () => {
    const directory = await makeDirectory();
    const uploads: string[] = [];
    const notifications: string[] = [];
    let lockHeld = false;
    let releaseCalls = 0;
    let interruptionChecks = 0;
    const dependencies = makeDependencies(
      makeStore({ put: async ({ key }) => uploads.push(key) })
    );
    dependencies.encryptDump = async (_inputPath, outputPath) => {
      await writeFile(outputPath, Buffer.alloc(128 * 1024 + 1, 0x5a));
    };
    dependencies.isInterrupted = () => {
      interruptionChecks += 1;
      return interruptionChecks >= 4;
    };
    dependencies.executionGuard = {
      acquire: async () => {
        lockHeld = true;
        return {
          assertHeld: () => expect(lockHeld).toBe(true),
          release: async () => {
            releaseCalls += 1;
            lockHeld = false;
          },
        };
      },
    };
    dependencies.notify = async (notification) => notifications.push(notification.event);

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({
      code: "backup_interrupted",
    });
    expect(interruptionChecks).toBeGreaterThanOrEqual(4);
    expect(uploads).toEqual([]);
    expect(notifications).toEqual(["backup_failed"]);
    expect(await readdir(directory)).toEqual([]);
    expect(releaseCalls).toBe(1);
    expect(lockHeld).toBe(false);
  });

  it("re-admits resources after acquiring the deployment lock", async () => {
    const directory = await makeDirectory();
    const dependencies = makeDependencies(makeStore());
    let locked = false;
    let admissionCalls = 0;
    dependencies.admitResources = async () => {
      admissionCalls += 1;
      if (admissionCalls === 2) expect(locked).toBe(true);
    };
    dependencies.executionGuard = {
      acquire: async () => {
        locked = true;
        return {
          assertHeld: () => expect(locked).toBe(true),
          release: async () => {
            locked = false;
          },
        };
      },
    };

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).resolves.toBeDefined();
    expect(admissionCalls).toBe(2);
    expect(locked).toBe(false);
  });

  it("fails closed on a positively identified interrupted attempt before dumping", async () => {
    const directory = await makeDirectory();
    const residual = await mkdtemp(join(directory, ".clashcookies-backup-attempt-v1-"));
    await writeFile(
      join(residual, ".clashcookies-backup-attempt-owner"),
      `clashcookies-backup-attempt-v1\npid=${process.pid}\nbackup_id=20261115T021500000Z-abc123\ntoken=${"a".repeat(32)}\n`,
      { mode: 0o600 }
    );
    const dependencies = makeDependencies(makeStore());
    const dump = vi.spyOn(dependencies, "runDump");
    const notifications: string[] = [];
    dependencies.notify = async (notification) => notifications.push(notification.event);

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({
      code: "backup_deferred",
      reason: "interrupted_artifact",
    });
    expect(dump).not.toHaveBeenCalled();
    expect(await stat(residual)).toBeDefined();
    expect(notifications).toEqual(["backup_deferred"]);
  });

  it("fails closed on an unresolved new-format residual and preserves legacy staging entries", async () => {
    const directory = await makeDirectory();
    const unresolved = await mkdtemp(join(directory, ".clashcookies-backup-attempt-v1-"));
    const legacyEntry = join(directory, ".clashcookies-backup-legacy-entry");
    await writeFile(legacyEntry, "preserve");
    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, makeDependencies(makeStore()))).rejects.toMatchObject({
      code: "backup_deferred",
      reason: "interrupted_artifact",
    });
    expect(await stat(unresolved)).toBeDefined();
    expect(await readFile(legacyEntry, "utf8")).toBe("preserve");
  });

  it("defers after bounded admission retries without emitting success", async () => {
    const directory = await makeDirectory();
    const notifications: Array<{ backupId: string; event: string; reason?: string }> = [];
    const dependencies = makeDependencies(makeStore());
    let admissionCalls = 0;
    dependencies.admitResources = async () => {
      admissionCalls += 1;
      throw new BackupExecutionError("backup_deferred", { reason: "resource_admission", retryable: true });
    };
    dependencies.notify = async (notification) => notifications.push(notification);
    dependencies.sleep = async () => undefined;

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({
      code: "backup_deferred",
      reason: "resource_admission",
    });
    expect(admissionCalls).toBe(3);
    expect(notifications).toEqual([
      { backupId: "20261115T021500000Z-abc123", event: "backup_deferred", reason: "resource_admission" },
    ]);
    expect(notifications.some((notification) => notification.event === "backup_succeeded")).toBe(false);
    expect(await readdir(directory)).toEqual([]);
  });

  it("fails interrupted work without success notification and cleans its owned directory", async () => {
    const directory = await makeDirectory();
    const notifications: string[] = [];
    const dependencies = makeDependencies(makeStore());
    dependencies.isInterrupted = () => true;
    dependencies.notify = async (notification) => notifications.push(notification.event);

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toMatchObject({
      code: "backup_interrupted",
    });
    expect(notifications).toEqual(["backup_failed"]);
    expect(await readdir(directory)).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("waits for an actual interrupted child before owned staging cleanup", async () => {
    const directory = await makeDirectory();
    const controller = new AbortController();
    const runner = createCommandRunner(controller.signal);
    const dependencies = makeDependencies(makeStore());
    dependencies.runDump = async () => {
      await runner(process.execPath, [
        "-e",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(143), 100)); setTimeout(() => undefined, 30000)",
      ]);
    };
    const backup = runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    controller.abort();
    await expect(backup).rejects.toBeDefined();
    expect(await readdir(directory)).toEqual([]);
  });

  it("retries an interrupted upload and accepts the verified object", async () => {
    const directory = await makeDirectory();
    let attempts = 0;
    const store = makeStore({
      put: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("simulated upload interruption");
      },
    });
    const result = await runBackup({ ...baseConfig, stagingDirectory: directory }, makeDependencies(store));
    expect(result.objects).toHaveLength(2);
    expect(attempts).toBe(3);
  });

  it("fails closed when an existing unique object has the wrong checksum", async () => {
    const directory = await makeDirectory();
    const store = makeStore({
      head: async () => ({ contentLength: 999, metadata: { sha256: "wrong" } }),
    });
    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, makeDependencies(store))).rejects.toThrow(
      "size mismatch"
    );
  });

  it("rejects retention shorter than the required class", async () => {
    const directory = await makeDirectory();
    const store = makeStore({
      retention: async () => ({ mode: "GOVERNANCE", retainUntil: new Date("2026-11-29T03:15:00.999Z") }),
    });
    const dependencies = makeDependencies(store);
    dependencies.now = () => new Date("2026-11-15T02:15:00.001Z");
    await expect(
      runBackup({ ...baseConfig, stagingDirectory: directory, weeklyUtcDay: 1 }, dependencies)
    ).rejects.toThrow("retention is shorter");
  });

  it("accepts retention exactly at the rounded required deadline", async () => {
    const directory = await makeDirectory();
    const store = makeStore({
      retention: async () => ({ mode: "GOVERNANCE", retainUntil: new Date("2026-11-29T03:15:01.000Z") }),
    });
    const dependencies = makeDependencies(store);
    dependencies.now = () => new Date("2026-11-15T02:15:00.001Z");

    await expect(
      runBackup({ ...baseConfig, stagingDirectory: directory, weeklyUtcDay: 1 }, dependencies)
    ).resolves.toBeDefined();
  });

  it("preserves the backup failure when its failure notification also fails", async () => {
    const directory = await makeDirectory();
    const logger = { log: vi.fn(), error: vi.fn() };
    const dependencies = makeDependencies(
      makeStore({ head: async () => ({ contentLength: 999, metadata: { sha256: "wrong" } }) })
    );
    dependencies.logger = logger;
    dependencies.notify = vi.fn(async (notification) => {
      if (notification.event === "backup_failed") throw new Error("monitor unavailable");
    });

    await expect(runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies)).rejects.toThrow(
      "size mismatch"
    );
    expect(dependencies.notify).toHaveBeenCalledWith({ backupId: "20261115T021500000Z-abc123", event: "backup_failed" });
    expect(logger.error).toHaveBeenCalledWith(
      "[backup] failure alert delivery failed backupId=20261115T021500000Z-abc123"
    );
  });

  it("logs only allowlisted diagnostic fields, never raw errors or subprocess stderr", () => {
    const error = Object.assign(
      new Error("request failed https://monitor.example.invalid/private-token AWS_SECRET_ACCESS_KEY=unlabelled-value"),
      {
        stage: "daily_object",
        code: "backup_command_failed",
        exitStatus: 1,
        stderr: "AWS_SECRET_ACCESS_KEY=aws-secret AWS_SESSION_TOKEN=session-secret PGPASSWORD=db-secret bearer-value",
      }
    );

    expect(formatBackupError(error)).toBe(
      "[backup] failed stage=daily_object code=backup_command_failed exit_status=1"
    );
    expect(formatBackupError(error)).not.toMatch(
      /aws-secret|session-secret|db-secret|bearer-value|unlabelled-value|monitor\\.example|private-token/
    );
  });

  it("fails closed for unknown error fields and untrusted diagnostic metadata", () => {
    const error = Object.assign(new Error("sensitive original error"), {
      stage: "AWS_SECRET_ACCESS_KEY=secret",
      code: "PGPASSWORD=secret",
      exitStatus: "42; AWS_SESSION_TOKEN=secret",
      stderr: "unlabelled secret",
    });
    expect(formatBackupError(error)).toBe("[backup] failed");
    expect(formatBackupError("https://private.example.invalid/token")).toBe("[backup] failed");
  });

  it("identifies the failing backup stage without revealing exception contents", async () => {
    const directory = await makeDirectory();
    const dependencies = makeDependencies(makeStore());
    dependencies.encryptDump = async () => {
      throw new Error("PGPASSWORD=db-secret arbitrary-secret");
    };

    try {
      await runBackup({ ...baseConfig, stagingDirectory: directory }, dependencies);
      throw new Error("expected backup failure");
    } catch (error) {
      expect(formatBackupError(error)).toBe("[backup] failed stage=age_encryption");
      expect(formatBackupError(error)).not.toContain("db-secret");
    }
  });
});
