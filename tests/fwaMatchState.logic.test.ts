import { describe, expect, it } from "vitest";
import { deriveWarState } from "../src/commands/fwa/matchState";

describe("deriveWarState", () => {
  it("does not read an ended war as active (substring regression)", () => {
    for (const raw of ["notInWar", "NOTINWAR", " notInWar "]) {
      expect(deriveWarState(raw)).toBe("notInWar");
    }
  });

  it("maps active CoC states, case-insensitively", () => {
    expect(deriveWarState("preparation")).toBe("preparation");
    expect(deriveWarState("inWar")).toBe("inWar");
    expect(deriveWarState(" INWAR ")).toBe("inWar");
  });

  it("treats ended, matchmaking, unknown and empty values as notInWar", () => {
    for (const raw of ["warEnded", "inMatchmaking", "enterWar", "", "garbage", null, undefined]) {
      expect(deriveWarState(raw)).toBe("notInWar");
    }
  });
});
