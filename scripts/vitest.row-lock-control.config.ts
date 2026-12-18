// Negative control for scripts/verify-postgres-suites.sh: loads BlacklistClanService without its row lock.
// The source file is never modified.
import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../vitest.config";

const SERVICE = "/src/services/BlacklistClanService.ts";
// Anchored on the fence comparison, so the mention of the lock in the service comment does not count.
const FENCE_LOCK = /("startTime" = \(\$\{input\.warStartTime\}[^`]*?)\bFOR UPDATE`/g;

export default mergeConfig(
  baseConfig,
  defineConfig({
    plugins: [
      {
        name: "remove-blacklist-row-lock",
        enforce: "pre",
        transform(code: string, id: string) {
          if (!id.replace(/\\/g, "/").endsWith(SERVICE)) return null;
          // Both fence queries (with and without a guild) must be found, or the control would prove nothing.
          const locks = code.match(FENCE_LOCK)?.length ?? 0;
          if (locks !== 2) throw new Error(`Row-lock control expected 2 fence locks, found ${locks}`);
          return { code: code.replace(FENCE_LOCK, "$1`"), map: null };
        },
      },
    ],
  }),
);
