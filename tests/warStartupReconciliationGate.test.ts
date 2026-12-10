import { beforeEach, describe, expect, it } from "vitest";
import { WarStartupReconciliationGate } from "../src/services/WarStartupReconciliationGate";

describe("WarStartupReconciliationGate", () => {
  let gate: WarStartupReconciliationGate;

  beforeEach(() => {
    gate = new WarStartupReconciliationGate();
  });

  it("fences nothing until armed", () => {
    expect(gate.isWarReconciled("#ABC", "guild-1")).toBe(true);
    expect(gate.isGuildWarReconciled("guild-1")).toBe(true);
    expect(gate.isCwlReconciled("#ABC")).toBe(true);
  });

  it("opens each polled clan only after its own reconciliation", () => {
    gate.arm(1_000);
    expect(gate.isWarReconciled("#ABC", "guild-1")).toBe(false);
    gate.setWarPollTargets(
      [
        { guildId: "guild-1", clanTag: "#ABC" },
        { guildId: "guild-1", clanTag: "#DEF" },
      ],
      2_000,
    );

    gate.markWarReconciled("guild-1", "abc", 3_000);

    expect(gate.warTrustedSinceMs("#ABC", "guild-1")).toBe(3_000);
    expect(gate.warTrustedSinceMs("#ABC")).toBe(3_000);
    expect(gate.isWarReconciled("#DEF", "guild-1")).toBe(false);
    expect(gate.isGuildWarReconciled("guild-1")).toBe(false);

    gate.markWarReconciled("guild-1", "#DEF", 4_000);

    expect(gate.isGuildWarReconciled("guild-1")).toBe(true);
  });

  it("does not hold clans the war poll does not own once its targets are known", () => {
    gate.arm(1_000);
    expect(gate.isWarReconciled("#UNTRACKED")).toBe(false);

    gate.setWarPollTargets([{ guildId: "guild-1", clanTag: "#ABC" }], 2_000);

    expect(gate.warTrustedSinceMs("#UNTRACKED")).toBe(2_000);
    expect(gate.isGuildWarReconciled("guild-2")).toBe(true);
  });

  it("tracks CWL reconciliation separately from war reconciliation", () => {
    gate.arm(1_000);
    gate.markWarReconciled("guild-1", "#ABC", 2_000);
    expect(gate.isCwlReconciled("#ABC")).toBe(false);

    gate.markCwlReconciled("#ABC", 3_000);

    expect(gate.cwlTrustedSinceMs("abc")).toBe(3_000);
  });
});
