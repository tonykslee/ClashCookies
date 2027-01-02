import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authority: vi.fn(),
  items: vi.fn(),
  purchases: vi.fn(),
  grants: vi.fn(),
  nickname: vi.fn(),
  sponsorship: vi.fn(),
  orders: vi.fn(),
}));
vi.mock("../src/services/DuskGuildEconomySettings", async (actual) => ({
  ...(await actual<object>()),
  getDuskGuildEconomyAuthority: mocks.authority,
}));
vi.mock("../src/services/GuildShopService", () => ({
  listGuildShopItems: mocks.items,
  listMemberPendingGuildShopPurchases: mocks.purchases,
}));
vi.mock("../src/services/duskRewards/grantStore", () => ({ listOpenDuskGrants: mocks.grants }));
vi.mock("../src/services/duskRewards/nicknameCatalog", () => ({ getDuskNicknameCatalogEntry: mocks.nickname }));
vi.mock("../src/services/duskRewards/sponsorshipCatalog", () => ({ getDuskSponsorshipCatalogEntry: mocks.sponsorship }));
vi.mock("../src/services/duskRewards/sponsorshipService", () => ({ duskSponsorshipService: { listOrders: mocks.orders } }));

import { buildDuskMarketRewards, hasDuskMarketRewards } from "../src/commands/duskMarketRewards";

const scope = { guildId: "123456789012345678", discordUserId: "234567890123456789" };
const offSale = (name: string) => ({
  key: name, name, detail: "detail", priceDuskits: null,
  availability: { status: "off_sale" as const, reason: "Not on sale yet." },
});
const view = async () => {
  const built = await buildDuskMarketRewards({ ...scope, prefix: "dusk:1", currencyEmoji: null });
  return { text: JSON.stringify(built.embed.toJSON()), row: built.row?.toJSON() as any };
};

describe("Dusk Market rewards catalog", () => {
  beforeEach(() => {
    mocks.authority.mockResolvedValue({ source: "legacy" });
    for (const mock of [mocks.items, mocks.purchases, mocks.grants, mocks.orders]) mock.mockResolvedValue([]);
    mocks.nickname.mockResolvedValue(offSale("Clean nickname"));
    mocks.sponsorship.mockResolvedValue(offSale("Clan-wide +1"));
  });

  it("shows off-sale rewards without a price or a button to buy them", async () => {
    const { text, row } = await view();
    expect(text).toContain("**Clean nickname** · not on sale: Not on sale yet.");
    expect(text).toContain("**Clan-wide +1** · not on sale");
    expect(row).toBeUndefined();
    await expect(hasDuskMarketRewards(scope)).resolves.toBe(false);
  });

  it("offers a button only for a reward on sale, and keeps one for a reward the member holds", async () => {
    mocks.nickname.mockResolvedValue({ ...offSale("Clean nickname"), priceDuskits: 30, availability: { status: "on_sale" } });
    expect((await view()).row.components.map((button: any) => button.custom_id)).toEqual(["dusk:1:nick"]);

    mocks.nickname.mockResolvedValue(offSale("Clean nickname"));
    mocks.grants.mockResolvedValue([{ sourceType: "nickname", state: "PENDING" }]);
    const held = await view();
    expect(held.text).toContain("Clean nickname · waiting for Discord to confirm");
    expect(held.row.components.map((button: any) => button.custom_id)).toEqual(["dusk:1:nick"]);
  });

  it("hides the extra Market entry when its evidence cannot be read", async () => {
    mocks.items.mockRejectedValue(new Error("unavailable"));
    await expect(hasDuskMarketRewards(scope)).resolves.toBe(false);
  });
});
