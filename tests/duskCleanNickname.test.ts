import { DiscordAPIError } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  quote: vi.fn(),
  purchase: vi.fn(),
  finish: vi.fn(),
  balance: vi.fn(),
  authority: vi.fn(),
  control: vi.fn(),
  links: vi.fn(),
  players: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: { playerLink: { findMany: mocks.links }, playerCurrent: { findMany: mocks.players } },
}));

vi.mock("../src/services/duskRewards/nicknameService", () => ({
  quoteDuskNickname: mocks.quote,
  purchaseDuskNickname: mocks.purchase,
  finishDuskNickname: mocks.finish,
}));
vi.mock("../src/services/DuskLedgerService", () => ({ duskLedgerService: { getBalanceSummary: mocks.balance } }));
vi.mock("../src/services/DuskGuildEconomySettings", async (actual) => ({
  ...(await actual<typeof import("../src/services/DuskGuildEconomySettings")>()),
  getDuskGuildEconomyAuthority: mocks.authority,
}));
vi.mock("../src/services/DuskMarketPurchaseControl", async (actual) => ({
  ...(await actual<typeof import("../src/services/DuskMarketPurchaseControl")>()),
  getDuskMarketPurchaseControl: mocks.control,
}));

import { handleDuskNicknameMarket } from "../src/commands/duskNicknameMarket";
import { defaultDuskGuildEconomyConfig } from "../src/services/DuskGuildEconomySettings";
import { readDuskNicknameSale } from "../src/services/duskRewards/nicknameCatalog";
import { createDiscordNicknameGateway } from "../src/services/duskRewards/nicknameGateway";
import { createNicknameGrantHandler } from "../src/services/duskRewards/nicknameHandler";
import { listDuskMemberClanTags, planDuskRestoredNickname } from "../src/services/duskRewards/nicknameRestore";

const GUILD = "500000000000000005";
const USER = "600000000000000006";
const apiError = (status: number, code = 0) =>
  new DiscordAPIError({ code, message: "x" }, code, status, "PATCH", "https://discord.test", {});

describe("clean nickname gateway", () => {
  const guildWith = (fetch: () => Promise<unknown>) => ({ id: GUILD, ownerId: "1", members: { fetch } }) as any;

  it.each([
    [400, "rejected"],
    [403, "rejected"],
    [404, "rejected"],
    [429, "unknown"],
    [500, "unknown"],
  ])("reports a %i answer to the one change request as %s", async (status, outcome) => {
    const patch = vi.fn().mockRejectedValue(apiError(status));
    await expect(createDiscordNicknameGateway(guildWith(vi.fn()), { patch }).set(USER, "Tilo")).resolves.toBe(outcome);
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the bot is above the member", true, 1, "2", null],
    ["the member is level or above", true, 0, "2", "highest role"],
    ["the bot lacks Manage Nicknames", false, 1, "2", "Manage Nicknames"],
    ["the member owns the server", true, 1, "1", "owner"],
  ])("checks the hierarchy when %s", async (_label, allowed, position, id, reason) => {
    const guild = guildWith(vi.fn().mockResolvedValue({ id, roles: { highest: {} } }));
    guild.members.fetchMe = vi.fn().mockResolvedValue({
      permissions: { has: () => allowed },
      roles: { highest: { comparePositionTo: () => position } },
    });
    const problem = await createDiscordNicknameGateway(guild).problem(USER);
    if (reason === null) expect(problem).toBeNull();
    else expect(problem).toContain(reason);
  });

  it("reads the server nickname with a forced fetch and tells a departed member from a failed read", async () => {
    const fetch = vi.fn().mockResolvedValue({ nickname: null, displayName: "Tilo" });
    const gateway = createDiscordNicknameGateway(guildWith(fetch));
    await expect(gateway.read(USER)).resolves.toEqual({ status: "present", nickname: null, displayName: "Tilo" });
    expect(fetch).toHaveBeenCalledWith({ user: USER, force: true });
    fetch.mockRejectedValueOnce(apiError(404, 10007));
    await expect(gateway.read(USER)).resolves.toEqual({ status: "member_absent" });
    fetch.mockRejectedValueOnce(new Error("timeout"));
    await expect(gateway.read(USER)).resolves.toEqual({ status: "unknown" });
  });
});

describe("clean nickname scheduler evidence", () => {
  it("reads the current clans of every linked account, and says unknown when one is not recorded", async () => {
    mocks.links.mockResolvedValue([{ playerTag: "#A" }, { playerTag: "#B" }]);
    mocks.players.mockResolvedValue([{ playerTag: "#A", currentClanTag: "#CLAN" }, { playerTag: "#B", currentClanTag: null }]);
    await expect(listDuskMemberClanTags(USER)).resolves.toEqual(["#CLAN"]);
    mocks.players.mockResolvedValue([{ playerTag: "#A", currentClanTag: "#CLAN" }]);
    await expect(listDuskMemberClanTags(USER)).resolves.toBeNull();
  });

  it("says a member with no linked account is unlinked, not outside every clan", async () => {
    mocks.links.mockResolvedValue([]);
    mocks.players.mockResolvedValue([]);
    await expect(listDuskMemberClanTags(USER)).resolves.toBe("unlinked");
    await expect(planDuskRestoredNickname({
      previous: "Bob | TAG",
      trackedClans: [{ tag: "#CLAN", shortName: "TAG", name: "Clan" } as any],
      memberClanTags: async () => "unlinked",
    })).resolves.toBe("Bob | TAG");
  });

  it("retries while the server cannot be reached", async () => {
    const handler = createNicknameGrantHandler({ guilds: { fetch: vi.fn().mockRejectedValue(new Error("down")) } } as any);
    await expect(handler.expire({ guildId: GUILD } as any, new Date())).resolves.toMatchObject({ status: "retry" });
    await expect(handler.reconcile({ guildId: GUILD } as any, new Date())).resolves.toMatchObject({ status: "retry" });
  });
});

describe("clean nickname sale state", () => {
  const env = { POLLING_ENV: "prod", DUSK_REWARD_SALES: "clean-nickname" } as NodeJS.ProcessEnv;
  const config = (priceDuskits: number | null, enabled = true) => {
    const value = defaultDuskGuildEconomyConfig(GUILD);
    value.market.mode = "open";
    value.market.cleanNickname = { enabled, priceDuskits };
    return { source: "database", config: value };
  };

  beforeEach(() => mocks.control.mockResolvedValue("uncontrolled"));

  it("is on sale only with database settings, an enabled item, a price and an open Market", async () => {
    mocks.authority.mockResolvedValue(config(30));
    await expect(readDuskNicknameSale(GUILD, env)).resolves.toMatchObject({ status: "on_sale", priceDuskits: 30 });
    for (const authority of [config(null), config(30, false), { source: "legacy" }, { source: "unavailable" }]) {
      mocks.authority.mockResolvedValue(authority);
      await expect(readDuskNicknameSale(GUILD, env)).resolves.toMatchObject({ status: "off_sale" });
    }
  });

  it("is off sale until the operator approves the type", async () => {
    mocks.authority.mockResolvedValue(config(30));
    await expect(readDuskNicknameSale(GUILD, { POLLING_ENV: "prod" } as NodeJS.ProcessEnv))
      .resolves.toMatchObject({ status: "off_sale" });
  });

  it("is off sale outside the active production runtime", async () => {
    mocks.authority.mockResolvedValue(config(30));
    await expect(readDuskNicknameSale(GUILD, { POLLING_ENV: "staging" } as NodeJS.ProcessEnv))
      .resolves.toMatchObject({ status: "off_sale" });
  });
});

describe("clean nickname Market screen", () => {
  const press = (customId: string, userId = USER) => ({
    customId,
    guildId: GUILD,
    guild: { id: GUILD, client: {} },
    user: { id: userId },
    deferred: false,
    replied: false,
    deferUpdate: vi.fn(),
    reply: vi.fn(),
    editReply: vi.fn(),
  });
  const open = (component: ReturnType<typeof press>) =>
    handleDuskNicknameMarket(component as any, { prefix: "dusk:abc", guildId: GUILD, discordUserId: USER });
  const drawn = (component: ReturnType<typeof press>) => JSON.parse(JSON.stringify(component.editReply.mock.calls[0]![0]));
  const ready = { status: "ready", current: "Tilo | RD", proposed: "Tilo", previous: "Tilo | RD", priceDuskits: 30, revision: 4, key: "abc123" };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.quote.mockResolvedValue(ready);
    mocks.balance.mockResolvedValue({ balance: 100, reserved: 0, available: 100 });
  });

  it("shows both names and the price, and binds confirm to that revision and nickname", async () => {
    const component = press("dusk:abc:nick");
    await open(component);
    const view = drawn(component);
    expect(view.embeds[0].description).toContain("Tilo | RD");
    expect(view.embeds[0].description).toContain("30 Duskits");
    expect(view.components[0].components.map((b: any) => b.custom_id)).toEqual(["dusk:abc:market", "dusk:abc:nick-confirm:4:abc123"]);
    expect(mocks.purchase).not.toHaveBeenCalled();
  });

  it("offers no confirm without enough Duskits or when off sale", async () => {
    mocks.balance.mockResolvedValue({ balance: 10, reserved: 0, available: 10 });
    const poor = press("dusk:abc:nick");
    await open(poor);
    mocks.quote.mockResolvedValue({ status: "unavailable", reason: "No price has been set yet." });
    const off = press("dusk:abc:nick");
    await open(off);
    for (const component of [poor, off]) expect(drawn(component).components[0].components).toHaveLength(1);
    expect(drawn(off).embeds[0].description).toContain("No price has been set yet.");
  });

  it("buys exactly what the pressed button carried", async () => {
    mocks.purchase.mockResolvedValue({ status: "applied" });
    await open(press("dusk:abc:nick-confirm:4:abc123"));
    expect(mocks.purchase).toHaveBeenCalledWith(expect.objectContaining({ guildId: GUILD, discordUserId: USER, revision: 4, key: "abc123" }));
  });

  it("shows an ended nickname that is still waiting to be restored", async () => {
    mocks.quote.mockResolvedValue({
      status: "open",
      grant: { state: "ACTIVE", expiresAt: new Date(0), priceDuskits: 30, lastProblem: "Dusk lacks the Manage Nicknames permission." },
    });
    const component = press("dusk:abc:nick");
    await open(component);
    expect(drawn(component).embeds[0].description).toContain("still restoring");
    expect(drawn(component).embeds[0].description).toContain("Manage Nicknames");
  });

  it("does nothing for another member's press", async () => {
    const component = press("dusk:abc:nick-confirm:4:abc123", "700000000000000007");
    await open(component);
    expect(mocks.purchase).not.toHaveBeenCalled();
    expect(component.editReply).not.toHaveBeenCalled();
  });
});
