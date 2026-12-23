import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const { postgresScenariosRequired, POSTGRES_SCENARIO_ROOTS } = require("../scripts/ci-test-selection.cjs");

const roots: string[] = execFileSync("git", ["ls-files", ...POSTGRES_SCENARIO_ROOTS], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const required = (...changed: string[]) => postgresScenariosRequired(changed, roots) as boolean;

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
    // The listener-level contest suite: the files it stops walking at, and the contest modules it names itself.
    "src/listeners/interactionCreate.ts",
    "src/Commands.ts",
    "src/commands/BaseContest.ts",
    "src/commands/BaseContestVoting.ts",
    "src/services/BaseContestDiscordGateway.ts",
    "tests/blacklistClan.postgres.test.ts",
    "tests/warArchiveReconciliation.postgres.integration.test.ts",
    "tests/helpers/disposableDatabase.ts",
    "tests/helpers/unitDatabaseGuard.ts",
  ])("runs for %s", (path) => {
    expect(required(path)).toBe(true);
  }, 20_000);

  it.each([
    "src/commands/Accounts.ts",
    "src/services/BanDisplayService.ts",
    "src/helper/compoAdviceEngine.ts",
    "tests/duskLedger.service.test.ts",
    "docs/commands.md",
  ])("does not run for %s", (path) => {
    expect(required(path)).toBe(false);
  }, 20_000);

  it("runs when any one changed path is relevant", () => {
    expect(required("src/commands/Accounts.ts", "src/services/BlacklistClanService.ts")).toBe(true);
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
