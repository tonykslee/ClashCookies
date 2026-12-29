import http from "node:http";
import { dozzleLog } from "./helper/dozzleLogger";
import { prisma } from "./prisma";
import { createOwnerConsoleHandler, resolveOwnerConsoleConfig } from "./services/web/OwnerConsoleServer";

/**
 * Entry point of the owner console process (`node dist/OwnerConsole.js`). It starts and stops on its own, with
 * or without the bot, and never logs in to Discord.
 */

/** How long an unfinished request may delay a stop. */
const DRAIN_MS = 8_000;

/** Purpose: listen when configured, and stop cleanly on SIGTERM or SIGINT. */
function main(): void {
  const config = resolveOwnerConsoleConfig(process.env);
  if (typeof config === "string") {
    dozzleLog.error(`[owner-console] event=not_started reason=${config}`);
    process.exitCode = 1;
    return;
  }
  // Prisma reads DATABASE_URL at first use; this process only ever connects with the console's own role.
  process.env.DATABASE_URL = config.databaseUrl;

  const handler = createOwnerConsoleHandler({ config });
  const server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => void handler(request, response));
  server.headersTimeout = 5_000;
  server.requestTimeout = 15_000;
  server.maxConnections = 64;
  server.on("error", (error: NodeJS.ErrnoException) => {
    dozzleLog.error(`[owner-console] event=listener_error code=${error.code ?? "unknown"}`);
    process.exit(1);
  });

  let stopping = false;
  /** Purpose: refuse new connections, let requests finish, release the database, exit 0. */
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => server.closeAllConnections(), DRAIN_MS).unref();
    server.close(() => {
      void prisma.$disconnect().finally(() => {
        dozzleLog.info("[owner-console] event=stopped");
        process.exit(0);
      });
    });
    // A kept-alive connection with no request on it must not hold the stop back.
    server.closeIdleConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  server.listen(config.port, config.host, () => dozzleLog.info(`[owner-console] event=listening port=${config.port}`));
}

main();
