/** Runs before every test file: replaces PrismaClient before any test or source module can construct one. */
import {
  BLOCKED_DATABASE_URL,
  createBlockedPrismaClient,
  verifyOptInDatabase,
} from "../helpers/unitDatabaseGuard";

// Set before @prisma/client loads, because loading it applies .env to variables that are still unset.
process.env.DATABASE_URL = BLOCKED_DATABASE_URL;

type ClientOptions = { datasources?: { db?: { url?: string } } };
type Guard = { RealPrismaClient: any; create: (options?: ClientOptions) => unknown };

// A worker process can run several files, and ESM keeps the first binding of a CommonJS export. So the
// export is replaced once per process and reads the current file's decision from here.
const GUARD = Symbol.for("clashcookies.databaseGuard");
const state = globalThis as unknown as Record<symbol, Guard | undefined>;

// Patching the exports object covers import, require and importActual alike.
let guard = state[GUARD];
if (!guard) {
  const prismaModule = require("@prisma/client");
  guard = state[GUARD] = { RealPrismaClient: prismaModule.PrismaClient, create: createBlockedPrismaClient };
  prismaModule.PrismaClient = function GuardedPrismaClient(options?: ClientOptions) {
    return state[GUARD]!.create(options);
  };
}
const { RealPrismaClient } = guard;
guard.create = createBlockedPrismaClient;

// Vitest 0.34 does not set expect's testPath this early. If this internal field changes, every file is
// refused and the opted-in suites fail loudly.
const testFile = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__?.filepath;

const allowedUrl = await verifyOptInDatabase(
  testFile,
  process.env,
  (url) => new RealPrismaClient({ datasources: { db: { url } } }),
);

guard.create = (options) => {
  const url = options?.datasources?.db?.url ?? process.env.DATABASE_URL;
  if (allowedUrl && url === allowedUrl) {
    return new RealPrismaClient({ ...options, datasources: { db: { url } } });
  }
  return createBlockedPrismaClient();
};
