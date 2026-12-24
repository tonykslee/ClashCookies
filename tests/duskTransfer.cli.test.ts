import { describe, expect, it } from "vitest";
import { parseDuskTransferArgs } from "../src/scripts/duskTransfer";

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

  it.each([
    ["no confirmation", ["hold", "--step", "payout", ...change]],
    ["an unknown step", ["hold", "--step", "everything", ...change, "--confirm"]],
    ["no reason", ["hold", "--step", "payout", "--actor", "tony", "--confirm"]],
    ["an unknown flag", ["hold", "--step", "payout", ...change, "--confirm", "--force"]],
  ])("refuses %s", (_name, argv) => {
    expect(() => parseDuskTransferArgs(argv)).toThrow();
  });
});
