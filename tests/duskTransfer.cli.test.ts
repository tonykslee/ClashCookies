import { describe, expect, it } from "vitest";
import { parseDuskTransferArgs } from "../src/scripts/duskTransfer";
import { parseDuskEarningArgs } from "../src/scripts/duskEarning";

const change = ["--actor", "tony", "--reason", "incident"];

describe("dusk-transfer operator arguments", () => {
  it("holds one step or all three", () => {
    expect(parseDuskTransferArgs(["hold", "--step", "payout", ...change, "--confirm"])).toEqual({
      command: "hold",
      steps: ["payout"],
      actor: "tony",
      reason: "incident",
    });
    expect(parseDuskTransferArgs(["release", "--step", "all", ...change, "--confirm"])).toMatchObject({
      steps: ["offers", "acceptance", "payout"],
    });
  });

  it("reads a pair check", () => {
    expect(parseDuskTransferArgs(["pair-check", "--guild", "g", "--clans", "#2PPP,#2QQQ"])).toEqual({
      command: "pair-check",
      guildId: "g",
      clanTags: ["#2PPP", "#2QQQ"],
    });
    expect(() => parseDuskTransferArgs(["pair-check", "--guild", "g", "--clans", "#2PPP"])).toThrow();
  });

  it.each([
    ["no confirmation", ["hold", "--step", "payout", ...change]],
    ["an unknown step", ["hold", "--step", "everything", ...change, "--confirm"]],
    ["no reason", ["hold", "--step", "payout", "--actor", "tony", "--confirm"]],
    ["an unknown flag", ["hold", "--step", "payout", ...change, "--confirm", "--force"]],
  ])("refuses %s", (_name, argv) => {
    expect(() => parseDuskTransferArgs(argv)).toThrow();
  });
});

describe("dusk-earning operator arguments", () => {
  const change = ["--guild", "earning-guild-a", "--actor", "operator", "--reason", "approved launch", "--confirm"];

  it("supports a private status read and confirmed activation, hold, and resume", () => {
    expect(parseDuskEarningArgs(["status", "--guild", "earning-guild-a"])).toEqual({
      command: "status",
      guildId: "earning-guild-a",
    });
    expect(parseDuskEarningArgs(["activate", ...change])).toMatchObject({ command: "activate", guildId: "earning-guild-a" });
    expect(parseDuskEarningArgs(["hold", ...change])).toMatchObject({ command: "hold", guildId: "earning-guild-a" });
    expect(parseDuskEarningArgs(["resume", ...change])).toMatchObject({ command: "resume", guildId: "earning-guild-a" });
  });

  it.each([
    ["missing confirmation", ["activate", ...change.slice(0, -1)]],
    ["missing actor", ["hold", "--guild", "earning-guild-a", "--reason", "incident", "--confirm"]],
    ["unknown action", ["release", ...change]],
    ["extra flag", ["resume", ...change, "--force"]],
  ])("refuses %s", (_name, args) => {
    expect(() => parseDuskEarningArgs(args)).toThrow();
  });
});
