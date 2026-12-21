import { describe, expect, it, vi } from "vitest";
import {
  CommandPermissionService,
  getCommandTargetsFromInteraction,
} from "../src/services/CommandPermissionService";

function interaction(commandName: string, subcommand: string | null) {
  return {
    commandName,
    options: {
      getSubcommandGroup: vi.fn().mockReturnValue(null),
      getSubcommand: vi.fn().mockReturnValue(subcommand),
    },
  } as any;
}

describe("/find-clan permissions", () => {
  it("uses the exact /compo place target, so a denied user gains no alias access", async () => {
    const compoTargets = getCommandTargetsFromInteraction(interaction("compo", "place"));
    const aliasTargets = getCommandTargetsFromInteraction(interaction("find-clan", null));
    const permissions = new CommandPermissionService({
      get: vi.fn().mockResolvedValue(null),
    } as any);
    const actor = {
      userId: "user-1",
      guildId: "guild-1",
      isAdministrator: false,
      roleIds: [],
    };

    expect(aliasTargets).toEqual(compoTargets);
    expect(aliasTargets).toEqual(["compo:place"]);
    await expect(permissions.canActorUseAnyTarget(compoTargets, actor)).resolves.toBe(false);
    await expect(permissions.canActorUseAnyTarget(aliasTargets, actor)).resolves.toBe(false);
  });
});
