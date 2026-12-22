import { afterEach, expect, it, vi } from "vitest";
import { DefaultRestOptions } from "discord.js";
import { guildRestRequest, PlatformDiscordClient } from "../src/services/PlatformDiscordClient";
import { platformGuildAccess } from "../src/services/PlatformGuildAccess";
import { SettingsService } from "../src/services/SettingsService";

vi.mock("../src/prisma", () => ({
  prisma: { $transaction: async (work: (tx: { $executeRaw: unknown }) => Promise<unknown>) => work({ $executeRaw: vi.fn() }) },
}));

const owner = "100000000000000001";
const a = "100000000000000002";
const b = "100000000000000003";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("keeps the owner DM path independent of blocked Discord events and queued writes", async () => {
  vi.stubEnv("DUSK_PLATFORM_OWNER_ID", owner);
  vi.stubEnv("POLLING_MODE", "active");
  let value: string | null = null;
  vi.spyOn(SettingsService.prototype, "get").mockImplementation(async () => value);
  const write = vi.spyOn(SettingsService.prototype, "set").mockImplementation(async (_, next) => { value = next; });
  await platformGuildAccess.refresh();
  const client = new PlatformDiscordClient({ intents: [], rest: { makeRequest: guildRestRequest(() => client) } });
  const fetch = vi.fn().mockResolvedValue({ owner: { ownerId: owner } });
  Object.assign(client, { application: { fetch } });
  const reply = vi.fn();
  const dm = (id: string, action: string) => client.emit("messageCreate", {
    author: { id }, channel: { isDMBased: () => true }, content: "!guild-access " + action, reply,
  } as never);
  const listener = vi.fn();
  client.on("messageCreate", listener);
  dm(b, `ban ${a} admin`);
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce({ owner: { id: b } });
  dm(owner, `ban ${a} stale owner`);
  dm(owner, `ban ${a} reviewed`);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
  expect(value).toContain("reviewed");
  expect(listener).not.toHaveBeenCalled();
  for (const event of ["interactionCreate", "messageCreate", "messageDelete", "messageReactionAdd",
    "messageReactionRemove", "guildMemberAdd"]) {
    if (event !== "messageCreate") client.on(event, listener);
    listener.mockClear();
    for (const guildId of [a, undefined, b]) {
      client.emit(event, { guildId, guild: { id: guildId }, message: { guildId } });
    }
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].guildId).toBe(b);
  }
  const send = vi.spyOn(DefaultRestOptions, "makeRequest").mockResolvedValue(new Response("{}"));
  client.rest.setToken("synthetic");
  client.channels.cache.set(a, { guildId: a, isDMBased: () => false } as never);
  client.channels.cache.set(b, { guildId: b, isDMBased: () => false } as never);
  await expect(client.rest.post(`/channels/${a}/messages`)).rejects.toThrow("Guild delivery unavailable");
  await expect(client.rest.patch(`/guilds/${a}/members/${owner}`)).rejects.toThrow("Guild delivery unavailable");
  await expect(client.rest.post("/channels/123/messages")).rejects.toThrow("Guild delivery unavailable");
  expect(send).not.toHaveBeenCalled();
  await client.rest.post(`/channels/${b}/messages`);
  expect(send).toHaveBeenCalledTimes(1);
  vi.stubEnv("POLLING_MODE", "mirror");
  dm(owner, `unban ${a} mirror`);
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.stubEnv("POLLING_MODE", "active");
  dm(owner, `inspect ${a}`);
  dm(owner, `unban ${a} resolved`);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(3));
  expect(write).toHaveBeenCalledTimes(2);
  expect(platformGuildAccess.allows(a)).toBe(true);
  await client.destroy();
});
