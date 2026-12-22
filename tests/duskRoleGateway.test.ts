import { DiscordAPIError } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createDiscordRoleGateway } from "../src/services/DuskEntitlementService";

const apiError = (status: number, code: number) =>
  new DiscordAPIError({ code, message: "synthetic" }, code, status, "PUT", "https://discord.invalid", {});

function guildWith(overrides: { fetch?: () => unknown; addRole?: () => unknown }) {
  const fetch = vi.fn(async () => overrides.fetch?.() ?? { roles: { cache: new Set<string>() } });
  const addRole = vi.fn(async () => overrides.addRole?.());
  return { guild: { members: { fetch, addRole } } as any, fetch, addRole };
}

const fail = (error: unknown) => () => {
  throw error;
};

describe("Dusk Discord role gateway", () => {
  it("reads the member fresh, never from cache", async () => {
    const { guild, fetch } = guildWith({ fetch: () => ({ roles: { cache: new Set(["role-1"]) } }) });
    const gateway = createDiscordRoleGateway(guild);
    expect(await gateway.read("user-1", "role-1")).toBe("present");
    expect(await gateway.read("user-1", "role-2")).toBe("absent");
    expect(fetch).toHaveBeenCalledWith({ user: "user-1", force: true });
  });

  it("reports only an unknown member as absent from the server", async () => {
    const gone = guildWith({ fetch: fail(apiError(404, 10007)) });
    expect(await createDiscordRoleGateway(gone.guild).read("user-1", "role-1")).toBe("member_absent");
    const broken = guildWith({ fetch: fail(new Error("timeout")) });
    expect(await createDiscordRoleGateway(broken.guild).read("user-1", "role-1")).toBe("unknown");
  });

  it.each([
    [apiError(403, 50013), "rejected"],
    [apiError(404, 10011), "rejected"],
    [apiError(500, 0), "unknown"],
    [new Error("socket hang up"), "unknown"],
  ])("treats only a definite Discord refusal as rejected (%#)", async (error, expected) => {
    const { guild } = guildWith({ addRole: fail(error) });
    expect(await createDiscordRoleGateway(guild).grant("user-1", "role-1")).toBe(expected);
  });
});
