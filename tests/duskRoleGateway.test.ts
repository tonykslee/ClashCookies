import { DiscordAPIError } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createDiscordRoleGateway, createSingleAttemptRest } from "../src/services/DuskEntitlementService";

const apiError = (status: number, code: number) =>
  new DiscordAPIError({ code, message: "synthetic" }, code, status, "PUT", "https://discord.invalid", {});

function guildWith(overrides: { fetch?: () => unknown; put?: () => unknown }) {
  const fetch = vi.fn(async () => overrides.fetch?.() ?? { roles: { cache: new Set<string>() } });
  const put = vi.fn(async () => overrides.put?.());
  return { guild: { id: "guild-1", members: { fetch } } as any, fetch, rest: { put } };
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
    const { guild, rest } = guildWith({ put: fail(error) });
    expect(await createDiscordRoleGateway(guild, rest).grant("user-1", "role-1")).toBe(expected);
    expect(rest.put).toHaveBeenCalledWith("/guilds/guild-1/members/user-1/roles/role-1", {
      reason: "Dusk Market purchase",
    });
  });

  it.each([
    ["a server error", async () => new Response("{}", { status: 500 })],
    ["an aborted request", async () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))],
  ])("sends a grant exactly once after %s", async (_label, respond) => {
    const makeRequest = vi.fn(respond);
    const rest = createSingleAttemptRest("synthetic-token", { makeRequest: makeRequest as any });
    const { guild } = guildWith({});
    expect(await createDiscordRoleGateway(guild, rest).grant("user-1", "role-1")).toBe("unknown");
    expect(makeRequest).toHaveBeenCalledTimes(1);
  });
});
