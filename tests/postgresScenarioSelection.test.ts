import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const { postgresScenariosRequired, POSTGRES_SCENARIO_ROOTS } = require("../scripts/ci-test-selection.cjs");

const roots: string[] = execFileSync("git", ["ls-files", ...POSTGRES_SCENARIO_ROOTS], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const required = (...changed: string[]) => postgresScenariosRequired(changed, roots) as boolean;

// These suites drive the real interaction listener, so they depend on everything it imports, commands included.
const LISTENER_SUITES = [
  "tests/baseContestLaunch.postgres.test.ts",
  "tests/developerApi.postgres.test.ts",
  "tests/rosterGuildScope.postgres.test.ts",
];
const otherSuitesRequire = (path: string) =>
  postgresScenariosRequired([path], roots.filter((root) => !LISTENER_SUITES.includes(root))) as boolean;
const UNRELATED_TO_OTHER_SUITES = [
  "src/commands/Accounts.ts",
  "src/commands/Ban.ts",
  "src/helper/compoAdviceEngine.ts",
];

/** Walks the real import graph, so a later import change that drops a path is noticed here. */
describe("PostgreSQL scenario selection", () => {
  it.each([
    "src/services/BlacklistClanService.ts",
    "src/services/PlayerCurrentService.ts",
    "src/services/AutoRoleRefreshService.ts",
    "src/services/NativeHeatMapRefRegenerationService.ts",
    "src/services/war-events/archiveReconciliation.ts",
    "src/services/TransferHubService.ts",
    // The transfer suite reads real clan state, which TransferHubService computes through this helper.
    "src/helper/compoActualStateView.ts",
    "tests/blacklistClan.postgres.test.ts",
    "tests/warArchiveReconciliation.postgres.integration.test.ts",
    "tests/helpers/disposableDatabase.ts",
    "tests/helpers/unitDatabaseGuard.ts",
  ])("runs for %s", (path) => {
    expect(required(path)).toBe(true);
  }, 20_000);

  it.each([
    // Guild authorization, command registration and runtime lifecycle, then the listener, registry and contest.
    "src/services/CommandPermissionService.ts",
    "src/services/PlatformGuildAccess.ts",
    "src/services/AdditionalGuildCommandRegistration.ts",
    "src/services/RuntimeLifecycle.ts",
    "src/listeners/interactionCreate.ts",
    "src/Commands.ts",
    "src/commands/BaseContestVoting.ts",
    "src/services/BaseContestDiscordGateway.ts",
    // Other commands count too: the listener imports them, and leaving them out would hide real dependencies.
    ...UNRELATED_TO_OTHER_SUITES,
  ])("runs the listener-level suites for %s", (path) => {
    for (const suite of LISTENER_SUITES) expect(postgresScenariosRequired([path], [suite])).toBe(true);
  }, 60_000);

  it.each(UNRELATED_TO_OTHER_SUITES)("is not selected by any other suite for %s", (path) => {
    expect(otherSuitesRequire(path)).toBe(false);
  }, 20_000);

  it.each([
    "tests/duskLedger.service.test.ts",
    "docs/commands.md",
  ])("does not run for %s", (path) => {
    expect(required(path)).toBe(false);
  }, 20_000);

  it("runs when any one changed path is relevant", () => {
    expect(required("docs/commands.md", "src/services/BlacklistClanService.ts")).toBe(true);
  });

  it("fails closed without a change list, roots or a readable import graph", () => {
    expect(required()).toBe(true);
    expect(postgresScenariosRequired(["src/commands/Accounts.ts"], [])).toBe(true);
    const root = ["tests/blacklistClan.postgres.test.ts"];
    for (const source of ['import "./missing";', "await import(name);", "const = ;"]) {
      expect(() => postgresScenariosRequired(["src/commands/Accounts.ts"], root, () => source)).toThrow();
    }
  });

  it("answers true from the command line when the range cannot be established", () => {
    const answer = execFileSync("node", ["scripts/ci-test-selection.cjs", "--postgres-scenarios", "base", "head"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(answer.trim()).toBe("true");
  });
});
