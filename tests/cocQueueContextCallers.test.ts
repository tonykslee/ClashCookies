import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Clash service refuses a read made outside `runWithCoCQueueContext`, and a timer or web request starts without
 * one. A file that owns either and handles the Clash service must set a context, or say here why it needs none.
 */
const NO_CONTEXT_NEEDED: Record<string, string> = {
  "services/CwlSeasonPublish.ts": "the timer is a lease heartbeat; publishing passes no Clash service",
  "services/RosterLifecycleSchedulerService.ts": "passes no Clash service: stored data only",
};
const OWNS_TIMER_OR_SERVER = /\b(?:setInterval|createServer)\(/;
const HANDLES_CLASH_SERVICE = /\bcocService\b|\bCoCService\b/;

const source = join(__dirname, "..", "src");
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "generated" ? [] : sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("timers and servers that use the Clash service", () => {
  it("each set a request queue context or need none", () => {
    const missing = sources(source).flatMap((path) => {
      const text = readFileSync(path, "utf8");
      const needsContext = OWNS_TIMER_OR_SERVER.test(text) && HANDLES_CLASH_SERVICE.test(text);
      return needsContext && !text.includes("runWithCoCQueueContext(") ? [relative(source, path).replace(/\\/g, "/")] : [];
    });
    expect(missing.sort()).toEqual(Object.keys(NO_CONTEXT_NEEDED).sort());
  });
});
