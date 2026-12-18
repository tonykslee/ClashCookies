/** Runs before every test file: replaces PrismaClient before any test or source module can construct one. */
import {
  BLOCKED_DATABASE_URL,
  createBlockedPrismaClient,
  verifyOptInDatabase,
} from "../helpers/unitDatabaseGuard";

// Set before @prisma/client loads, because loading it applies .env to variables that are still unset.
process.env.DATABASE_URL = BLOCKED_DATABASE_URL;

// Patching the exports object covers import, require and importActual alike.
const prismaModule = require("@prisma/client");
const ORIGINAL = Symbol.for("clashcookies.originalPrismaClient");
const RealPrismaClient = (prismaModule[ORIGINAL] ??= prismaModule.PrismaClient);

// Vitest 0.34 does not set expect's testPath this early. If this internal field changes, every file is
// refused and the opted-in suites fail loudly.
const testFile = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath;

const allowedUrl = await verifyOptInDatabase(
  testFile,
  process.env,
  (url) => new RealPrismaClient({ datasources: { db: { url } } }),
);

prismaModule.PrismaClient = function GuardedPrismaClient(options?: { datasources?: { db?: { url?: string } } }) {
  const url = options?.datasources?.db?.url ?? process.env.DATABASE_URL;
  if (allowedUrl && url === allowedUrl) {
    return new RealPrismaClient({ ...options, datasources: { db: { url } } });
  }
  return createBlockedPrismaClient();
};
