import { configDefaults, defineConfig } from "vitest/config";

// Set by CI to skip files that another job runs or that the change cannot affect.
const ciExcluded = (process.env.CI_VITEST_EXCLUDE ?? "").split(",").filter(Boolean);

export default defineConfig({
  test: {
    environment: "node",
    // Fail closed: no test reaches a database unless tests/helpers/unitDatabaseGuard.ts opts it in.
    setupFiles: ["tests/setup/isolateEnv.ts", "tests/setup/databaseGuard.ts"],
    threads: true,
    minThreads: 1,
    maxThreads: 2,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...ciExcluded],
    coverage: {
      enabled: false,
    },
  },
});

