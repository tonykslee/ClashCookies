import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Everything the owner console process can load. It must never reach the bot, a Discord client, CoC services,
 * pollers or the runtime lifecycle, so a new entry here is a decision to review, not a list to refresh.
 */
const root = resolve(__dirname, "..");

function reachable(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    const name = relative(root, file).replace(/\\/g, "/");
    if (files.has(name)) return;
    files.add(name);
    // Includes `require` and dynamic `import` calls as well as static imports.
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      if (!fileName.startsWith(".")) {
        packages.add(fileName);
        continue;
      }
      const base = join(dirname(file), fileName);
      const target = [`${base}.ts`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
      if (!target) throw new Error(`${name} imports ${fileName}, which this check cannot follow`);
      visit(target);
    }
  };
  visit(resolve(root, entry));
  return { files: [...files].sort(), packages: [...packages].sort() };
}

describe("owner console process", () => {
  it("loads only the console, the shared web session, the policy store and their helpers", () => {
    expect(reachable("src/OwnerConsole.ts")).toEqual({
      files: [
        "src/OwnerConsole.ts",
        // Pure rules for the Servers and Clans screens, shared with the bot: a tie flag, a tag, a sync's outcome
        // and a stored lineup similarity (with the two constants that validate it).
        "src/helper/blacklistTieStatus.ts",
        "src/helper/clashTag.ts",
        "src/helper/compoRosterScoring.ts",
        "src/helper/compoWeightScheme.ts",
        "src/helper/dozzleLogger.ts",
        "src/helper/fwaLineupSimilarityCapture.ts",
        "src/helper/fwaOpponentInfo.ts",
        "src/helper/logRedaction.ts",
        "src/helper/nativeProvisionalPolicyRegistry.ts",
        "src/helper/syncOutcome.ts",
        "src/prisma.ts",
        // Command totals for the Personal screen; no writes.
        "src/services/platformPolicy/PersonalUseReader.ts",
        // Reads stored evidence for those screens; no writes.
        "src/services/platformPolicy/PlatformOverviewReader.ts",
        "src/services/platformPolicy/PlatformPolicyStore.ts",
        "src/services/platformPolicy/featureCatalog.ts",
        "src/services/platformPolicy/policyDocument.ts",
        "src/services/web/DiscordWebSession.ts",
        "src/services/web/OwnerConsoleServer.ts",
      ],
      // `fs` and `path` are for the page files, read once from a fixed list.
      packages: ["@prisma/client", "node:crypto", "node:fs", "node:http", "node:path", "node:util"],
    });
  });
});

describe("owner console start-up", () => {
  const settings = {
    DUSK_OWNER_CONSOLE_ENABLED: "true",
    DUSK_OWNER_CONSOLE_ORIGIN: "https://console.example",
    DUSK_OWNER_CONSOLE_SESSION_SECRET: "private-value-".repeat(3),
    DUSK_OWNER_CONSOLE_DATABASE_URL: "postgresql://console:private-value@127.0.0.1:1/console",
    DISCORD_OAUTH_CLIENT_ID: "client-id",
    DISCORD_OAUTH_CLIENT_SECRET: "private-value",
    DUSK_PLATFORM_OWNER_ID: "111111111111111111",
  };

  const entry = ["-r", "ts-node/register/transpile-only", "src/OwnerConsole.ts"];

  it.each(["SIGTERM", "SIGINT"] as const)("stops with exit 0 on %s although a connection is kept alive", async (signal) => {
    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => done(free));
      });
    });
    const child = spawn(process.execPath, entry, {
      cwd: root,
      env: { PATH: process.env.PATH, ...settings, DUSK_OWNER_CONSOLE_PORT: String(port) },
    });
    const agent = new http.Agent({ keepAlive: true });
    let output = "";
    try {
      const exited = new Promise<number | null>((done) => child.on("exit", done));
      await new Promise<void>((done, reject) => {
        for (const stream of [child.stdout, child.stderr]) {
          stream.on("data", (chunk) => {
            output += chunk;
            if (output.includes("event=listening")) done();
          });
        }
        child.on("exit", () => reject(new Error(`The console did not start: ${output}`)));
      });
      // Signed out, so no database is needed; the agent keeps the connection open afterwards.
      const status = await new Promise<number>((done, reject) => {
        http
          .get({ host: "127.0.0.1", port, path: "/api/session", headers: { host: "console.example" }, agent }, (response) => {
            response.resume().on("end", () => done(response.statusCode!));
          })
          .on("error", reject);
      });
      expect(status).toBe(401);
      const signalled = Date.now();
      child.kill(signal);
      expect(await exited).toBe(0);
      // Well inside the eight seconds allowed for an unfinished request.
      expect(Date.now() - signalled).toBeLessThan(4_000);
      expect(output).toContain("event=stopped");
      expect(output).not.toContain("private-value");
    } finally {
      agent.destroy();
      child.kill("SIGKILL");
    }
  }, 40_000);

  it.each([
    ["disabled", { DUSK_OWNER_CONSOLE_ENABLED: "" }],
    ["bot_token_present", { DISCORD_TOKEN: "private-value" }],
    ["invalid_config", { DUSK_OWNER_CONSOLE_ORIGIN: "http://private-value.example" }],
  ])("exits without listening, saying only %s", (reason, change) => {
    const run = spawnSync(process.execPath, entry, {
      cwd: root,
      env: { PATH: process.env.PATH, ...settings, ...change },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(`${run.stdout}${run.stderr}`.trim()).toBe(`[error] [owner-console] event=not_started reason=${reason}`);
  }, 40_000);
});
