import { describe, expect, it } from "vitest";
import { COMMAND_PERMISSION_TARGETS } from "../src/services/CommandPermissionService";

describe("accounts:add-weight permission target", () => {
  it("is a configurable target", () => {
    expect(COMMAND_PERMISSION_TARGETS).toContain("accounts:add-weight");
    expect(COMMAND_PERMISSION_TARGETS).toContain("defer:add");
  });
});
